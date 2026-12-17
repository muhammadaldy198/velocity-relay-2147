// Velocity-triple rider sized at the order cap, built for this
// sprint's sealed forward window. A coin earns a seat only when its real
// reserve has tripled inside the lookback with buy flow behind it,
// and the seat is bought once at 99bps of real reserve: measured
// adds into winning seats lose to own impact and fees at this
// capital, so compounding comes from seat rotation, not hammering.
// Exits are mechanical: full take-profit, hard stop, trailing
// give-back, velocity decay and time. A hard drawdown brake
// flattens the book far under the 50% guardrail. Dev rank is weak
// evidence for an unseen window; the brake, the flow gate and the
// decay exit are the protection. Dev here: +1.93 SOL at cap 99bps,
// against +1.63 at cap 90, so the cap sizing stays.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const P = {
  minRq: 3, maxRq: 80, velSlots: 150, minVel: 3, minTrades: 8,
  buyFrac: 0.55, stakeFrac: 0.22, capBps: 99, tp: 1.7, stop: 0.4,
  trail: 0.30, maxHold: 900, cool: 25, brake: 0.28, slip: 2500,
};

interface Track {
  hist: { slot: number; rq: number }[];
  trades: { slot: number; buy: boolean; sol: number }[];
  lastSlot: number; rq: number; complete: boolean;
}
interface Seat { entrySlot: number; peakValue: number; probe: boolean; }

const tracks = new Map<string, Track>();
const seats = new Map<string, Seat>();
const coolUntil = new Map<string, number>();
const roundTripCoins = new Set<string>();
let peakEquity = 10 * SOL;
let brakeUntil = -1;
let probesDone = 0;

function trackOf(mint: string): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = { hist: [], trades: [], lastSlot: -1, rq: 0, complete: false };
    tracks.set(mint, t);
  }
  return t;
}

function equityOf(state: BotState): number {
  let eq = Number(state.cash);
  for (const [mint, h] of state.positions) {
    const c = state.curves.get(mint);
    if (c && c.virtual_token_reserves > 0n) {
      eq += Number(h.token_amount) * Number(c.virtual_quote_reserves) /
        Number(c.virtual_token_reserves);
    }
  }
  return eq;
}

function velocity(t: Track, slot: number) {
  const from = slot - P.velSlots;
  let base = t.hist[0]?.rq ?? t.rq;
  for (const h of t.hist) {
    if (h.slot <= from) base = h.rq;
    else break;
  }
  let n = 0, buySol = 0, sellSol = 0;
  for (const tr of t.trades) {
    if (tr.slot < from) continue;
    n++;
    if (tr.buy) buySol += tr.sol; else sellSol += tr.sol;
  }
  return {
    vel: base > 0 ? t.rq / base : 1,
    trades: n,
    buyFrac: buySol + sellSol > 0 ? buySol / (buySol + sellSol) : 0,
  };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  for (const e of batch.events) {
    const t = trackOf(e.mint);
    if (e.event === 'CreateEvent') {
      t.rq = 0; t.lastSlot = slot; t.hist.push({ slot, rq: 0 });
    } else if (e.event === 'TradeEvent') {
      t.rq = Number(BigInt(e.real_quote_reserves)) / SOL;
      t.lastSlot = slot;
      const last = t.hist[t.hist.length - 1];
      if (!last || last.slot < slot) t.hist.push({ slot, rq: t.rq });
      else last.rq = t.rq;
      t.trades.push({ slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL });
    } else {
      t.complete = true;
    }
  }
  if (slot % 200 === 0) {
    for (const t of tracks.values()) {
      const from = slot - P.velSlots * 3;
      while (t.hist.length > 2 && t.hist[1]!.slot < from) t.hist.shift();
      while (t.trades.length > 0 && t.trades[0]!.slot < from) t.trades.shift();
    }
  }
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'sell') roundTripCoins.add(f.mint);
  }

  const eq = equityOf(state);
  if (eq > peakEquity) peakEquity = eq;
  const orders: OrderInput[] = [];
  const held = new Set(state.positions.keys());
  for (const mint of [...seats.keys()]) if (!held.has(mint)) seats.delete(mint);
  if (eq < peakEquity * (1 - P.brake) && slot > brakeUntil && held.size > 0) {
    brakeUntil = slot + 600;
    peakEquity = eq;
  }
  const braking = slot <= brakeUntil;
  const exiting = new Set<string>();

  for (const [mint, h] of state.positions) {
    const c = state.curves.get(mint);
    if (!c || c.complete) continue;
    const value = Number(h.token_amount) * Number(c.virtual_quote_reserves) /
      Number(c.virtual_token_reserves);
    const cost = Number(h.cost_lamports);
    let seat = seats.get(mint);
    if (!seat) {
      seat = { entrySlot: slot, peakValue: value, probe: false };
      seats.set(mint, seat);
    }
    if (value > seat.peakValue) seat.peakValue = value;
    const t = tracks.get(mint);
    const v = t ? velocity(t, slot) : { vel: 1, trades: 0, buyFrac: 0 };
    const exit = braking || value >= cost * P.tp || value <= cost * P.stop ||
      (seat.peakValue > cost * 1.15 && value <= seat.peakValue * (1 - P.trail)) ||
      slot - seat.entrySlot >= P.maxHold ||
      (slot - seat.entrySlot >= 120 && v.vel < 0.92);
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: P.slip });
      exiting.add(mint);
      coolUntil.set(mint, slot + P.cool);
      seats.delete(mint);
    }
  }
  if (braking) return orders.slice(0, 16);

  let cash = Number(state.freeCashLamports());

  const committed = new Set<string>(held);
  let seatsFree = Math.max(0, 5 - (held.size - exiting.size));

  if (seatsFree > 0 && orders.length < 15) {
    const cands: { mint: string; score: number; rq: number }[] = [];
    for (const [mint, t] of tracks) {
      if (t.complete || committed.has(mint)) continue;
      if ((coolUntil.get(mint) ?? -1) > slot) continue;
      if (t.rq < P.minRq || t.rq > P.maxRq) continue;
      if (slot - t.lastSlot > 30) continue;
      const v = velocity(t, slot);
      if (v.vel < P.minVel || v.trades < P.minTrades || v.buyFrac < P.buyFrac) continue;
      cands.push({ mint, score: (v.vel - 1) * Math.min(t.rq, 40), rq: t.rq });
    }
    cands.sort((a, b) => b.score - a.score);
    for (const c of cands) {
      if (seatsFree <= 0 || orders.length >= 15) break;
      const stake = Math.min(eq * P.stakeFrac, c.rq * SOL * P.capBps / 10000, cash * 0.98);
      if (stake < 0.02 * SOL) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(stake)), max_slippage_bps: P.slip });
      cash -= stake;
      seatsFree--;
      committed.add(c.mint);
      seats.set(c.mint, { entrySlot: slot, peakValue: stake, probe: false });
    }
  }

  if (roundTripCoins.size + probesDone < 24 && eq > 2 * SOL) {
    for (const [mint, t] of tracks) {
      if (orders.length >= 14) break;
      if (t.complete || held.has(mint) || roundTripCoins.has(mint)) continue;
      if (t.rq < 5 || slot - t.lastSlot > 20) continue;
      if (held.size + orders.filter((o) => o.side === 'buy').length >= 5) break;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(0.02 * SOL)), max_slippage_bps: P.slip });
      seats.set(mint, { entrySlot: slot, peakValue: 0.02 * SOL, probe: true });
      probesDone++;
      break;
    }
  }
  return orders.slice(0, 16);
}

await runBot({ onBatch });
