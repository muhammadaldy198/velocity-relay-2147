// Dec 16 sprint rider. The hello frame sets capital and caps;
// each batch is one slot of pump.fun flow. A mint earns a seat
// when its real reserve has tripled over 150 slots with buy flow
// behind it, sized once at 99bps of reserve (dev +1.93 SOL here,
// against +1.63 at 90bps). Orders exit mechanically: take-profit
// 1.7x, stop 0.4x, 30% trail, velocity decay, 900-slot clock.
// A 28% drawdown brake flattens the book under the 50% guardrail.
// The final window is sealed and forward, so robustness over dev
// rank: no adds into winners, they measured as impact losses.

import { runBot, type BotState, type OrderInput as Order } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const CFG = {
  minRq: 3, maxRq: 80, lookback: 150, minVel: 3, minTrades: 8,
  buyFrac: 0.55, stakeFrac: 0.22, capBps: 99, take: 1.7,
  stop: 0.4, trail: 0.30, maxHold: 900, cool: 25, brake: 0.28,
  slip: 2500,
};

interface Track { rq: number; lastSlot: number; complete: boolean; hist: { slot: number; rq: number }[]; trades: { slot: number; buy: boolean; sol: number }[] }
interface Seat { since: number; peak: number; probe: boolean }

const tracks = new Map<string, Track>();
const seats = new Map<string, Seat>();
const coolUntil = new Map<string, number>();
const roundTripCoins = new Set<string>();
let peakEquity = 0;
let pauseUntil = -1;
let probesDone = 0;

function flow(t: Track, slot: number) {
  const from = slot - CFG.lookback;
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

await runBot({
  onBatch(state: BotState, batch) {
    const slot = batch.slot;
    for (const ev of batch.events) {
      let t = tracks.get(ev.mint);
      if (!t) { t = { rq: 0, lastSlot: -1, complete: false, hist: [], trades: [] }; tracks.set(ev.mint, t); }
      if (ev.event === 'CreateEvent') {
        t.rq = 0; t.lastSlot = slot; t.hist.push({ slot, rq: 0 });
      } else if (ev.event === 'TradeEvent') {
        t.rq = Number(BigInt(ev.real_quote_reserves)) / SOL;
        t.lastSlot = slot;
        const last = t.hist[t.hist.length - 1];
        if (!last || last.slot < slot) t.hist.push({ slot, rq: t.rq });
        else last.rq = t.rq;
        t.trades.push({ slot, buy: ev.is_buy, sol: Number(BigInt(ev.quote_amount)) / SOL });
      } else {
        t.complete = true;
      }
    }
    if (slot % 200 === 0) {
      for (const t of tracks.values()) {
        const from = slot - CFG.lookback * 3;
        while (t.hist.length > 2 && t.hist[1]!.slot < from) t.hist.shift();
        while (t.trades.length > 0 && t.trades[0]!.slot < from) t.trades.shift();
      }
    }
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'sell') roundTripCoins.add(f.mint);
    }

    const equity = equityOf(state);
    if (equity > peakEquity) peakEquity = equity;
    const held = new Set(state.positions.keys());
    for (const mint of [...seats.keys()]) if (!held.has(mint)) seats.delete(mint);

    const orders: Order[] = [];
    if (equity < peakEquity * (1 - CFG.brake) && slot > pauseUntil && held.size > 0) {
      pauseUntil = slot + 600;
      peakEquity = equity;
    }
    const braking = slot <= pauseUntil;
    const exiting = new Set<string>();
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const track = tracks.get(mint);
      if (!curve || curve.complete) continue;
      const value = Number(pos.token_amount) * Number(curve.virtual_quote_reserves) /
        Number(curve.virtual_token_reserves);
      let seat = seats.get(mint);
      if (!seat) { seat = { since: slot, peak: value, probe: false }; seats.set(mint, seat); }
      if (value > seat.peak) seat.peak = value;
      const cost = Number(pos.cost_lamports);
      const heldFor = slot - seat.since;
      let exit = braking;
      if (value >= cost * CFG.take) exit = true;
      if (value <= cost * CFG.stop) exit = true;
      if (seat.peak > cost * 1.15 && value <= seat.peak * (1 - CFG.trail)) exit = true;
      if (heldFor >= CFG.maxHold) exit = true;
      if (track && heldFor >= 120 && flow(track, slot).vel < 0.92) exit = true;
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: CFG.slip });
        exiting.add(mint);
        coolUntil.set(mint, slot + CFG.cool);
        seats.delete(mint);
      }
    }
    if (braking || slot <= pauseUntil) return orders.slice(0, 16);

    let cash = Number(state.freeCashLamports());
    const seatsFree = Math.max(0, 5 - (held.size - exiting.size));
    if (seatsFree > 0 && orders.length < 15) {
      const cands: { mint: string; score: number; rq: number }[] = [];
      for (const [mint, t] of tracks) {
        if (t.complete || held.has(mint)) continue;
        if ((coolUntil.get(mint) ?? -1) > slot) continue;
        if (t.rq < CFG.minRq || t.rq > CFG.maxRq) continue;
        if (slot - t.lastSlot > 30) continue;
        const f = flow(t, slot);
        if (f.vel < CFG.minVel || f.trades < CFG.minTrades || f.buyFrac < CFG.buyFrac) continue;
        cands.push({ mint, score: (f.vel - 1) * Math.min(t.rq, 40), rq: t.rq });
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands.slice(0, seatsFree)) {
        const stake = Math.min(equity * CFG.stakeFrac, c.rq * SOL * CFG.capBps / 10000, cash * 0.98);
        if (stake < 0.02 * SOL) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(stake)), max_slippage_bps: CFG.slip });
        cash -= stake;
        seats.set(c.mint, { since: slot, peak: stake, probe: false });
      }
    }

    if (roundTripCoins.size + probesDone < 24 && equity > 2 * SOL) {
      for (const [mint, t] of tracks) {
        if (orders.length >= 14) break;
        if (t.complete || held.has(mint) || roundTripCoins.has(mint)) continue;
        if (t.rq < 5 || slot - t.lastSlot > 20) continue;
        if (held.size + orders.filter((o) => o.side === 'buy').length >= 5) break;
        const stake = 0.02 * SOL;
        if (cash < stake) break;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(stake), max_slippage_bps: CFG.slip });
        cash -= stake;
        probesDone++;
        seats.set(mint, { since: slot, peak: stake, probe: true });
        break;
      }
    }
    return orders.slice(0, 16);
  },
});
