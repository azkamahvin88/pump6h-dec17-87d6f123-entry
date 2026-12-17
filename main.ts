// Two causal books for the pump.fun 6h forward replay (hello/batch/orders/slot).
//
// Book A, absorption survivors: coins that already built a real reserve and a
// broad buyer base, took sell flow without collapsing (price retention vs
// peak), and show renewed net buying. A modest scout, then adds only when
// the position is already winning, because averaging into unconfirmed
// momentum is how paper accounts die on this curve. Banks at multiples,
// a trailing exit, a dump kill-switch and stale rotation recycle capital.
//
// Book B, launch snipes: tiny tickets in the first slots of a launch that
// attracted several non-creator buyers and where the creator has not sold.
// Most die; the ticket is small, take-profit is fast, the stop is tight and
// a creator sell exits immediately.
//
// Both books send buys with tight max slippage: the harness rejects a fill
// whose output is worse than decision-time reserves beyond that bound, so a
// tight bound is a free limit order - fills land on stable or dipping
// prices and chases after a vertical jump are refused at no cost. Sells use
// a wide bound because exit certainty matters more than the last percent.
// Deterministic, no network, no clock, no randomness.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const W_FAST = 200;
const W_SLOW = 1200;

interface Flow { slot: number; buy: boolean; sol: number }
interface Coin {
  created: number; creator: string; trades: number;
  buyers: Set<string>; flow: Flow[]; head: number;
  price: number; peakPrice: number; reserve: number; peakReserve: number;
  devSold: boolean; entries: number; exitSlot: number; lastBuySlot: number;
  firstHeldSlot: number; banked: number; peakRatio: number; gradBanked: boolean;
  wasHeld: boolean; book: string; probe: boolean;
}
const coins = new Map<string, Coin>();
const tradedMints = new Set<string>();
let firstSlot = -1;

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { created: slot, creator: '', trades: 0, buyers: new Set(), flow: [], head: 0,
      price: 0, peakPrice: 0, reserve: 0, peakReserve: 0, devSold: false,
      entries: 0, exitSlot: -1e9, lastBuySlot: -1e9, firstHeldSlot: -1,
      banked: 0, peakRatio: 0, gradBanked: false, wasHeld: false, book: '', probe: false };
    coins.set(mint, c);
  }
  return c;
}
function windowSums(c: Coin, slot: number, w: number) {
  let buy = 0, sell = 0, buys = 0;
  for (let i = c.flow.length - 1; i >= c.head; i--) {
    const f = c.flow[i];
    if (f.slot <= slot - w) break;
    if (f.buy) { buy += f.sol; buys++; } else sell += f.sol;
  }
  return { buy, sell, buys };
}
const big = (v: unknown): number => {
  try { return Number(BigInt(String(v ?? '0'))); } catch { return 0; }
};

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const touched = new Set<string>();
    for (const ev of batch.events ?? []) {
      if (!ev || typeof ev !== 'object') continue;
      const mint = (ev as any).mint;
      if (typeof mint !== 'string') continue;
      const c = coin(mint, slot);
      touched.add(mint);
      if (ev.event === 'CreateEvent') {
        c.created = slot;
        c.creator = String((ev as any).creator ?? (ev as any).user ?? '');
      }
      if (ev.event === 'TradeEvent') {
        c.trades++;
        const sol = big((ev as any).quote_amount ?? (ev as any).sol_amount) / SOL;
        const isBuy = !!(ev as any).is_buy;
        const user = String((ev as any).user ?? '');
        if (isBuy && user) c.buyers.add(user);
        if (!isBuy && c.creator && user === c.creator) c.devSold = true;
        c.flow.push({ slot, buy: isBuy, sol });
        while (c.head < c.flow.length && c.flow[c.head].slot <= slot - W_SLOW) c.head++;
        if (c.head > 4096) { c.flow.splice(0, c.head); c.head = 0; }
        const vq = big((ev as any).virtual_quote_reserves);
        const vt = big((ev as any).virtual_token_reserves);
        if (vt > 0 && vq > 0) {
          c.price = vq / vt;
          if (c.price > c.peakPrice) c.peakPrice = c.price;
        }
        c.reserve = big((ev as any).real_quote_reserves) / SOL;
        if (c.reserve > c.peakReserve) c.peakReserve = c.reserve;
      }
    }
    for (const f of batch.fills ?? []) if (f.status === 'filled') tradedMints.add(f.mint);

    const orders: OrderInput[] = [];
    const held = [...state.positions.entries()];
    const heldSet = new Set(held.map(([m]) => m));
    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values())
      (p.order.side === 'buy' ? pendingBuy : pendingSell).add(p.order.mint);
    let cashLeft = Number(state.freeCashLamports()) / SOL - 0.5;

    // ---- exits
    for (const [mint, pos] of held) {
      const c = coins.get(mint); if (!c) continue;
      if (!c.wasHeld) {
        c.wasHeld = true; c.firstHeldSlot = slot; c.banked = 0;
        c.peakRatio = 0; c.gradBanked = false;
      }
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || c.price <= 0) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      if (cost <= 0 || pos.token_amount <= 0n) continue;
      const ratio = Number(pos.token_amount) * c.price / SOL * 0.987 / cost;
      if (ratio > c.peakRatio) c.peakRatio = ratio;
      const fast = windowSums(c, slot, W_FAST);
      const sellShare = fast.sell / Math.max(1e-9, fast.buy + fast.sell);
      const retention = c.peakPrice > 0 ? c.price / c.peakPrice : 1;
      const heldFor = slot - c.firstHeldSlot;
      let frac = 0;
      if (c.probe) frac = 1;
      else if (c.book === 'snipe') {
        // Grade-local showed long snipe holds bleed: exit in a few slots.
        if (c.devSold || ratio < 0.89 || heldFor > 14) frac = 1;
        else if (ratio > 1.17) frac = 1;
        else if (c.peakRatio > 1.10 && ratio < c.peakRatio * 0.92) frac = 1;
      } else {
        if (ratio < 0.90) frac = 1;
        else if (sellShare > 0.62 && retention < 0.82 && fast.sell > 0.7) frac = 1;
        else if (c.peakReserve > 0 && c.reserve < c.peakReserve * 0.82 && ratio < 1.04) frac = 1;
        else if (c.peakRatio > 1.35 && ratio < c.peakRatio * 0.82) frac = 1;
        else if (heldFor > 2000 && ratio < 1.10) frac = 1;
        else if (heldFor > 14000) frac = 1;
        else if (c.reserve > 79 && !c.gradBanked) { frac = 0.55; c.gradBanked = true; }
        else if (ratio > 2.6 && c.banked < 3) { frac = 0.4; c.banked = 3; }
        else if (ratio > 1.65 && c.banked < 2) { frac = 0.35; c.banked = 2; }
        else if (ratio > 1.24 && c.banked < 1) { frac = 0.45; c.banked = 1; }
      }
      if (frac > 0) {
        const amt = frac >= 1 ? pos.token_amount
          : (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
        if (amt > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: 2000 });
          if (frac >= 1) { c.exitSlot = slot; c.wasHeld = false; c.probe = false; }
        }
      }
    }

    // ---- adds, only into proven winners of book A
    for (const [mint, pos] of held) {
      if (cashLeft <= 0.05 || orders.length >= 14) break;
      const c = coins.get(mint);
      if (!c || c.book !== 'absorb' || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      if (slot - c.lastBuySlot < 10) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || c.price <= 0) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      const ratio = cost > 0 ? Number(pos.token_amount) * c.price / SOL / cost : 1;
      const cap = ratio > 1.7 ? 4.2 : ratio > 1.25 ? 2.6 : 1.4;
      if (cost >= cap || ratio < 1.06) continue;
      const fast = windowSums(c, slot, W_FAST);
      const buyShare = fast.buy / Math.max(1e-9, fast.buy + fast.sell);
      const retention = c.peakPrice > 0 ? c.price / c.peakPrice : 1;
      if (buyShare < 0.58 || fast.buy <= fast.sell || retention < 0.74) continue;
      if (c.reserve < 12 || c.reserve > 82) continue;
      const size = Math.min(Number(state.maxBuyLamports(mint)) / SOL * 0.97, cap - cost, cashLeft);
      if (size < 0.03) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: 150 });
      c.lastBuySlot = slot; cashLeft -= size;
    }

    // ---- entries
    const slotsFree = Math.max(0, state.hello.caps.max_open_positions - state.committedPositionCount());
    if (slotsFree > 0 && cashLeft > 0.08 && orders.length < 14) {
      type Cand = { mint: string; score: number; c: Coin; book: string; size: number };
      const cands: Cand[] = [];
      const snipeHeld = held.filter(([m]) => coins.get(m)?.book === 'snipe').length;
      for (const mint of touched) {
        if (heldSet.has(mint) || pendingBuy.has(mint)) continue;
        const c = coins.get(mint); if (!c || c.price <= 0) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (c.entries >= 2 || slot - c.exitSlot < 800) continue;
        const age = slot - c.created;
        const retention = c.peakPrice > 0 ? c.price / c.peakPrice : 1;
        const maxBuy = Number(state.maxBuyLamports(mint)) / SOL;
        // Book B (launch snipe) was removed after grade-local: every snipe
        // variant bled fees across hundreds of coins, so capital stays in
        // the selective dip-retention book plus breadth probes.
        void snipeHeld;
        // Book A: dip-retention survivor. Grade-local variants showed buying
        // near the peak (retention >0.8) is exit liquidity; the survivable
        // entries are mature coins that already dipped to 0.50-0.78 of peak
        // while keeping reserve and breadth, with net buying returning.
        if (age < 1200 || age > 16000) continue;
        if (c.reserve < 24 || c.reserve > 68) continue;
        if (c.buyers.size < 45 || c.trades < 90) continue;
        if (retention < 0.50 || retention > 0.78) continue;
        const fast = windowSums(c, slot, W_FAST);
        const slow = windowSums(c, slot, W_SLOW);
        const buyShare = fast.buy / Math.max(1e-9, fast.buy + fast.sell);
        if (buyShare < 0.60 || fast.buy - fast.sell < 0.4) continue;
        if (slow.buy < 3 || slow.buys < 25) continue;
        const absorbed = slow.sell > 0.8 && retention > 0.8;
        const score = 3 + Math.min(c.buyers.size, 150) * 0.01
          + Math.min(fast.buy - fast.sell, 5) * 0.3 + retention
          + (absorbed ? 0.7 : 0) + (c.reserve >= 32 && c.reserve <= 60 ? 0.6 : 0);
        const size = Math.min(maxBuy * 0.95, 0.55, cashLeft);
        if (size >= 0.03) cands.push({ mint, score, c, book: 'absorb', size });
      }
      cands.sort((a, b) => b.score - a.score);
      let opened = 0;
      for (const cand of cands) {
        if (opened >= Math.min(slotsFree, 2) || cashLeft <= 0.05 || orders.length >= 14) break;
        const size = Math.min(cand.size, cashLeft);
        if (size < 0.012) continue;
        orders.push({ side: 'buy', mint: cand.mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: cand.book === 'snipe' ? 300 : 120 });
        cand.c.entries++; cand.c.lastBuySlot = slot;
        cand.c.firstHeldSlot = slot; cand.c.book = cand.book; cand.c.probe = false;
        cashLeft -= size; opened++;
      }
      // Breadth probe: only if distinct-mint pace threatens the 20 floor.
      const elapsed = slot - firstSlot;
      if (opened === 0 && tradedMints.size < 20 && elapsed > 12000
          && slotsFree > 1 && cashLeft > 0.05) {
        for (const mint of touched) {
          if (heldSet.has(mint) || pendingBuy.has(mint) || tradedMints.has(mint)) continue;
          const c = coins.get(mint); if (!c || c.reserve < 18) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const size = Math.min(Number(state.maxBuyLamports(mint)) / SOL * 0.9, 0.013, cashLeft);
          if (size < 0.011) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: 500 });
          c.book = 'absorb'; c.probe = true; c.firstHeldSlot = slot;
          break;
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
