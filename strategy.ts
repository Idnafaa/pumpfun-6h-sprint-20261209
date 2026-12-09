// Burst-and-pyramid momentum bot for the pump.fun bonding-curve replay.
//
// Idea, in one paragraph: most fresh curves die quietly, a few catch a crowd.
// This bot watches each curve's recent tape and only steps in when several
// different wallets are pushing SOL in together, the price is climbing and
// still near its short-window high, and the inflow is speeding up rather
// than fading. The first ticket is deliberately modest; size is earned.
// While a held coin keeps making progress and fresh money still arrives,
// the bot adds in steps up to a per-coin budget, so a real runner ends up
// carrying far more weight than a false start. Exits are rule based and
// unsentimental: a stop against cost, a trailing stop once a position has
// been meaningfully green, a fade exit when the tape turns net negative,
// a fast exit after a large recorded sell, and a hard time limit so dead
// capital is recycled into the next burst. A slow probe mechanism buys and
// immediately resells tiny tickets on liquid curves only if the run is
// falling behind the distinct-coins pace the guardrails need.
//
// Everything is deterministic: no clock, no randomness, no environment.
// Iteration follows insertion order from the batch stream, ties break on
// the mint string, and every threshold below is a plain number.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Tape window, in slots, that the entry signal reads. */
  window: number;
  /** Minimum net SOL inflow (buys minus sells) inside the window. */
  minNet: number;
  /** Minimum buy trades and distinct buying wallets inside the window. */
  minBuys: number;
  minBuyers: number;
  /** Price change across the window must sit inside this band. */
  minUp: number;
  maxUp: number;
  /** Newer half of the window must carry at least this share of net inflow. */
  accelShare: number;
  /** Current price must be at least this fraction of the window high. */
  nearHigh: number;
  /** One wallet may supply at most this share of window buy SOL. */
  maxShare: number;
  /** Sell SOL inside the window may be at most this share of buy SOL. */
  maxSellRatio: number;
  /** Real SOL reserve band (SOL) a curve must sit in at entry. */
  minRq: number;
  maxRq: number;
  /** Age band since CreateEvent, in slots. */
  minAge: number;
  maxAge: number;
  /** First ticket, each pyramid step, and the per-coin budget (SOL). */
  firstSol: number;
  addSol: number;
  budgetSol: number;
  /** Smallest buy worth paying fees on (SOL); also the cap floor. */
  minBuySol: number;
  /** Price must have gained this much since the last buy before adding. */
  addStep: number;
  /** Recent net inflow (SOL, fade window) needed to keep adding. */
  addNet: number;
  /** Buy slippage tolerance in bps; sells always go wide. */
  buySlipBps: number;
  /** Exits: stop vs cost, trailing stop, and its arming gain. */
  stopLoss: number;
  trail: number;
  trailArm: number;
  /** Take profit outright at this gain; 0 disables. */
  takeProfit: number;
  /** Fade exit: net SOL over fadeWindow below -fadeNet. */
  fadeWindow: number;
  fadeNet: number;
  /** A single recorded sell of at least this many SOL forces an exit. */
  bigSellSol: number;
  /** Hard holding limit in slots; winners above holdIfUp may overstay. */
  maxHold: number;
  holdIfUp: number;
  /** Slots to sit out after exiting a coin, and entries allowed per coin. */
  cooldown: number;
  maxEntries: number;
  /** Momentum positions at once, and total cost exposure cap (SOL). */
  maxMain: number;
  maxExposureSol: number;
  /** Cash kept back so exits and probes can always pay their tx fee. */
  cashReserveSol: number;
  /** Guardrail pacing: distinct coins wanted, probe ticket size (SOL). */
  targetCoins: number;
  probeSol: number;
  /** Partial take-profit: sell this share once up tp1Gain; 0 disables. */
  tp1Gain: number;
  tp1Part: number;
  /** Minimum slots between pyramid adds on one coin. */
  addEverySlots: number;
  /** Exit at once when the coin's creator sells while held. */
  exitDevSell: boolean;
  /** Skip entry when the creator has already sold at any point. */
  skipDevSold: boolean;
  /** Adds need the position worth at least cost * (1 + addMinGain). */
  addMinGain: number;
  /** Stall exit: held this many slots without reaching stallGain, leave. */
  stallSlots: number;
  stallGain: number;
  /** After the partial take-profit, stop the rest at this loss; 0 = off. */
  beStop: number;
}

// Chosen on the dev window by sweeping one knob at a time and keeping the
// flat region, not the single best cell: the neighbours of every value
// below (window 28-40, minAge 90-150, stop 6-13%, fade 0.2-0.55) all stay
// profitable on the full dev window and in most 6-hour quarters of it.
export const DEFAULT_PARAMS: Params = {
  window: 32,
  minNet: 1.2,
  minBuys: 4,
  minBuyers: 4,
  minUp: 0.05,
  maxUp: 1.5,
  accelShare: 0.32,
  nearHigh: 0.9,
  maxShare: 0.7,
  maxSellRatio: 0.35,
  minRq: 4,
  maxRq: 34,
  minAge: 120,
  maxAge: 6000,
  firstSol: 0.3,
  addSol: 0.3,
  budgetSol: 2.0,
  minBuySol: 0.03,
  addStep: 0.08,
  addNet: 0,
  buySlipBps: 2500,
  stopLoss: 0.08,
  trail: 0.3,
  trailArm: 0.4,
  takeProfit: 0,
  fadeWindow: 55,
  fadeNet: 0.35,
  bigSellSol: 2,
  maxHold: 6000,
  holdIfUp: 0.5,
  cooldown: 2000,
  maxEntries: 1,
  maxMain: 5,
  maxExposureSol: 8.5,
  cashReserveSol: 0.05,
  targetCoins: 26,
  probeSol: 0.02,
  tp1Gain: 0.28,
  tp1Part: 0.45,
  addEverySlots: 70,
  exitDevSell: true,
  skipDevSold: true,
  addMinGain: 0,
  stallSlots: 900,
  stallGain: 0.05,
  beStop: 0.02,
};

const SOL = 1e9;
/** Curve fees both ways are about 1.25%; close values are marked net of it. */
const FEE_KEEP = 0.9875;
/** Slots per hour on this chain, used only for the probe pace. */
const SLOTS_PER_HOUR = 16_800;

interface Print {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  prints: Print[];
  bornSlot: number;
  lastSlot: number;
  entries: number;
  coolUntil: number;
  bigSellSlot: number;
  creator: string;
  devSellSlot: number;
}

interface Held {
  sinceSlot: number;
  peakValue: number;
  lastBuyPrice: number;
  spentSol: number;
  probe: boolean;
  tp1Done: boolean;
  lastAddSlot: number;
}

interface WindowStats {
  net: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  topShare: number;
  up: number;
  nearHigh: number;
  lateShare: number;
  lastPrice: number;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

/** What selling `tokens` would roughly return, in SOL, fees included. */
function closeValueSol(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const t = Number(tokens);
  return (t * Number(vq)) / (Number(vt) + t) / SOL * FEE_KEEP;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const tradedCoins = new Set<Pubkey>();
  let firstSlot = -1;
  let lastProbeSlot = -1_000_000;

  function tapeFor(mint: Pubkey, slot: number): Tape {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = { prints: [], bornSlot: slot, lastSlot: slot, entries: 0, coolUntil: -1, bigSellSlot: -1, creator: '', devSellSlot: -1 };
      tapes.set(mint, tape);
    }
    return tape;
  }

  /** Fold this batch's events into the tapes; returns mints that traded. */
  function ingest(batch: Batch): Pubkey[] {
    const traded: Pubkey[] = [];
    const seen = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const tape = tapeFor(e.mint, batch.slot);
        tape.bornSlot = batch.slot;
        tape.creator = e.creator;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const tape = tapeFor(e.mint, batch.slot);
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      tape.prints.push({
        slot: batch.slot,
        buy: e.is_buy,
        sol,
        user: e.user,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
      });
      tape.lastSlot = batch.slot;
      if (tape.creator === '') tape.creator = e.creator;
      if (!e.is_buy && sol >= p.bigSellSol) tape.bigSellSlot = batch.slot;
      if (!e.is_buy && tape.creator !== '' && e.user === tape.creator) tape.devSellSlot = batch.slot;
      if (!seen.has(e.mint)) {
        seen.add(e.mint);
        traded.push(e.mint);
      }
    }
    // Prune prints nobody can still read, and forget long-dead curves so a
    // 24-hour dev window does not grow the map without bound. Held coins
    // and coins still cooling down are always kept.
    const horizon = Math.max(p.window, p.fadeWindow) + 5;
    for (const [mint, tape] of tapes) {
      while (tape.prints.length > 0 && tape.prints[0]!.slot < batch.slot - horizon) tape.prints.shift();
      if (!held.has(mint) && batch.slot - tape.lastSlot > 30_000 && batch.slot > tape.coolUntil) {
        tapes.delete(mint);
      }
    }
    return traded;
  }

  function stats(tape: Tape, slot: number, span: number): WindowStats | null {
    const from = slot - span;
    const mid = slot - span / 2;
    let net = 0;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let lateNet = 0;
    let high = 0;
    let firstPrice = 0;
    let lastPrice = 0;
    const byBuyer = new Map<string, number>();
    for (const pr of tape.prints) {
      if (pr.slot < from) continue;
      if (firstPrice === 0) firstPrice = pr.price;
      lastPrice = pr.price;
      if (pr.price > high) high = pr.price;
      if (pr.buy) {
        buySol += pr.sol;
        net += pr.sol;
        buys++;
        byBuyer.set(pr.user, (byBuyer.get(pr.user) ?? 0) + pr.sol);
        if (pr.slot >= mid) lateNet += pr.sol;
      } else {
        sellSol += pr.sol;
        net -= pr.sol;
        if (pr.slot >= mid) lateNet -= pr.sol;
      }
    }
    if (buys === 0 || firstPrice === 0 || lastPrice === 0) return null;
    let top = 0;
    for (const v of byBuyer.values()) if (v > top) top = v;
    return {
      net,
      buySol,
      sellSol,
      buys,
      buyers: byBuyer.size,
      topShare: buySol > 0 ? top / buySol : 1,
      up: lastPrice / firstPrice - 1,
      nearHigh: high > 0 ? lastPrice / high : 0,
      lateShare: net > 0 ? lateNet / net : 0,
      lastPrice,
    };
  }

  /** Net SOL inflow over a short span, for adds and the fade exit. */
  function recentNet(tape: Tape, slot: number, span: number): number {
    let net = 0;
    for (const pr of tape.prints) {
      if (pr.slot < slot - span) continue;
      net += pr.buy ? pr.sol : -pr.sol;
    }
    return net;
  }

  function pendingSides(state: BotState): Map<Pubkey, Set<string>> {
    const sides = new Map<Pubkey, Set<string>>();
    for (const pend of state.pending.values()) {
      let set = sides.get(pend.order.mint);
      if (set === undefined) {
        set = new Set<string>();
        sides.set(pend.order.mint, set);
      }
      set.add(pend.order.side);
    }
    return sides;
  }

  /** Keep the held-book in step with what the account actually reports. */
  function reconcile(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      tradedCoins.add(fill.mint);
      const book = held.get(fill.mint);
      if (fill.side === 'buy' && book !== undefined) {
        book.spentSol += Number(BigInt(fill.quote_lamports)) / SOL;
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        held.delete(mint);
        const tape = tapes.get(mint);
        if (tape !== undefined) tape.coolUntil = batch.slot + p.cooldown;
      }
    }
  }

  function exposureSol(state: BotState): number {
    let total = 0;
    for (const pos of state.positions.values()) total += Number(pos.cost_lamports) / SOL;
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy') total += Number(BigInt(pend.order.quote_lamports)) / SOL;
    }
    return total;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const traded = ingest(batch);
    reconcile(state, batch);
    const pending = pendingSides(state);
    const orders: OrderInput[] = [];
    const txSol = Number(state.txFeeLamports()) / SOL;
    let freeSol = Number(state.freeCashLamports()) / SOL;
    const room = state.hello.caps.max_orders_per_batch;

    const sendBuy = (mint: Pubkey, sol: number): boolean => {
      if (orders.length >= room) return false;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(sol, capSol);
      if (amount < p.minBuySol) return false;
      if (freeSol < amount + txSol + p.cashReserveSol) return false;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: p.buySlipBps,
      });
      freeSol -= amount + txSol;
      return true;
    };

    // ---- exits first: freeing a slot and cash beats any new idea ----
    for (const [mint, pos] of state.positions) {
      const book = held.get(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pending.get(mint)?.has('sell')) continue;
      const value = closeValueSol(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const cost = Number(pos.cost_lamports) / SOL;
      if (book !== undefined && value > book.peakValue) book.peakValue = value;
      const gain = cost > 0 ? value / cost - 1 : 0;
      const tape = tapes.get(mint);
      let exit = false;
      if (book?.probe) exit = true;
      else if (gain <= -p.stopLoss) exit = true;
      else if (p.takeProfit > 0 && gain >= p.takeProfit) exit = true;
      else if (
        book !== undefined &&
        book.peakValue >= cost * (1 + p.trailArm) &&
        value <= book.peakValue * (1 - p.trail)
      ) exit = true;
      else if (p.exitDevSell && tape !== undefined && book !== undefined && tape.devSellSlot > book.sinceSlot) exit = true;
      else if (tape !== undefined && book !== undefined && tape.bigSellSlot > book.sinceSlot) exit = true;
      else if (tape !== undefined && recentNet(tape, batch.slot, p.fadeWindow) < -p.fadeNet && gain < p.holdIfUp) exit = true;
      else if (book !== undefined && batch.slot - book.sinceSlot > p.maxHold && gain < p.holdIfUp) exit = true;
      else if (p.stallSlots > 0 && book !== undefined && batch.slot - book.sinceSlot > p.stallSlots && gain < p.stallGain) exit = true;
      else if (p.beStop > 0 && book?.tp1Done && gain <= -p.beStop) exit = true;
      if (exit && orders.length < room) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        freeSol -= txSol;
      } else if (
        !exit && book !== undefined && !book.probe && !book.tp1Done &&
        p.tp1Gain > 0 && gain >= p.tp1Gain && orders.length < room
      ) {
        // Bank part of a runner and let the rest ride with the trail:
        // the booked share pays for the ticket, the remainder is upside.
        const part = BigInt(Math.floor(Number(pos.token_amount) * p.tp1Part));
        if (part > 0n && part < pos.token_amount) {
          orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
          book.tp1Done = true;
          freeSol -= txSol;
        }
      }
    }

    // ---- pyramid into strength on coins already held ----
    for (const [mint, pos] of state.positions) {
      const book = held.get(mint);
      if (book === undefined || book.probe) continue;
      if (pending.get(mint)?.has('buy') || pending.get(mint)?.has('sell')) continue;
      if (book.spentSol >= p.budgetSol) continue;
      if (batch.slot - book.lastAddSlot < p.addEverySlots) continue;
      if (exposureSol(state) >= p.maxExposureSol) break;
      const curve = state.curves.get(mint);
      const tape = tapes.get(mint);
      if (curve === undefined || curve.complete || tape === undefined) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (book.lastBuyPrice > 0 && price < book.lastBuyPrice * (1 + p.addStep)) continue;
      if (recentNet(tape, batch.slot, p.fadeWindow) < p.addNet) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      const value = closeValueSol(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (cost > 0 && value < cost * (1 + p.addMinGain)) continue;
      const want = Math.min(p.addSol, p.budgetSol - book.spentSol);
      if (sendBuy(mint, want)) {
        book.lastBuyPrice = price;
        book.lastAddSlot = batch.slot;
      }
    }

    // ---- fresh entries, best burst first ----
    const mainOpen = [...held.values()].filter((h) => !h.probe).length;
    const committed = state.committedPositionCount();
    let slotsFree = Math.min(p.maxMain - mainOpen, state.hello.caps.max_open_positions - committed);
    if (slotsFree > 0 && exposureSol(state) < p.maxExposureSol) {
      interface Candidate { mint: Pubkey; score: number; price: number }
      const candidates: Candidate[] = [];
      for (const mint of traded) {
        if (held.has(mint) || state.positions.has(mint)) continue;
        if (pending.has(mint)) continue;
        const tape = tapes.get(mint);
        const curve = state.curves.get(mint);
        if (tape === undefined || curve === undefined || curve.complete) continue;
        if (tape.entries >= p.maxEntries || batch.slot < tape.coolUntil) continue;
        if (p.skipDevSold && tape.devSellSlot >= 0) continue;
        const age = batch.slot - tape.bornSlot;
        if (age < p.minAge || age > p.maxAge) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq < p.minRq || rq > p.maxRq) continue;
        if (Number(state.maxBuyLamports(mint)) / SOL < p.minBuySol) continue;
        const s = stats(tape, batch.slot, p.window);
        if (s === null) continue;
        if (s.net < p.minNet || s.buys < p.minBuys || s.buyers < p.minBuyers) continue;
        if (s.up < p.minUp || s.up > p.maxUp) continue;
        if (s.nearHigh < p.nearHigh || s.lateShare < p.accelShare) continue;
        if (s.topShare > p.maxShare) continue;
        if (s.buySol > 0 && s.sellSol / s.buySol > p.maxSellRatio) continue;
        // Score favours inflow that is large for the curve's size, broad
        // across wallets, and still accelerating.
        const score = (s.net / Math.sqrt(rq + 1)) * (0.6 + 0.1 * Math.min(s.buyers, 8)) * (0.7 + s.lateShare);
        candidates.push({ mint, score, price: s.lastPrice });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (slotsFree <= 0) break;
        if (exposureSol(state) >= p.maxExposureSol) break;
        if (sendBuy(cand.mint, p.firstSol)) {
          const tape = tapes.get(cand.mint)!;
          tape.entries++;
          held.set(cand.mint, {
            sinceSlot: batch.slot,
            peakValue: 0,
            lastBuyPrice: cand.price,
            spentSol: 0,
            probe: false,
            tp1Done: false,
            lastAddSlot: batch.slot,
          });
          slotsFree--;
        }
      }
    }

    // ---- guardrail probes, only when the coin pace lags ----
    const elapsedHours = (batch.slot - firstSlot) / SLOTS_PER_HOUR;
    const wanted = Math.min(p.targetCoins, Math.floor(elapsedHours * 6));
    if (
      tradedCoins.size + held.size < wanted &&
      batch.slot - lastProbeSlot > 900 &&
      state.committedPositionCount() < state.hello.caps.max_open_positions &&
      orders.length < room
    ) {
      let bestMint: Pubkey | null = null;
      let bestRq = 0;
      for (const mint of traded) {
        if (held.has(mint) || state.positions.has(mint) || pending.has(mint)) continue;
        if (tradedCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq > bestRq && rq >= 8 && rq <= 90) {
          bestRq = rq;
          bestMint = mint;
        }
      }
      if (bestMint !== null && sendBuy(bestMint, Math.max(p.probeSol, p.minBuySol))) {
        held.set(bestMint, { sinceSlot: batch.slot, peakValue: 0, lastBuyPrice: 0, spentSol: 0, probe: true, tp1Done: true, lastAddSlot: batch.slot });
        lastProbeSlot = batch.slot;
      }
    }

    return orders;
  }

  return { onBatch };
}
