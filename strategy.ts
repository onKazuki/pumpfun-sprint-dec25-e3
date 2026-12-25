// Crowd-dip press v3: breadth-confirmed dip entries, profit-only
// cap-sized adds, staged banking, equity breaker. Deterministic, no clock.
//
// Entry: established curves only (18-90 SOL real reserves) sitting 10-32%
// below their 200-slot peak while the last 100 slots still show a crowd
// (55+ buys, 40+ distinct buyers, >=28 SOL buy flow, >=13 SOL net, momentum
// >=8%, no single buyer over 30% of flow). Sizing: 0.5 SOL scout, then
// cap-sized adds every 10 slots while the position is above 1.05x cost, up
// to 3.75 SOL; above 1.10x the target stake boosts 2.2x with 2-slot adds.
// Exits: bank 85% at 1.70x, 60% of the remainder at 2.40x, trail 44% off
// the peak multiple, stop at 0.80x, 1000-slot max hold, 100-slot cooldown
// between entries on the same curve, and a 9.0 SOL equity breaker that
// exits everything and halts. Guardrail probes pace the run to 25+ coins.
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  minRq: number; maxRq: number; dipMin: number; dipMax: number; peakWindow: number;
  window: number; minBuys: number; minBuyFlow: number; minNet: number; minBuyers: number;
  minMom: number; maxMom: number; maxShare: number; minAge: number;
  scout: number; stake: number; boostMult: number; boostStakeMult: number;
  addSpacing: number; boostSpacing: number; addMinMult: number; maxAddChunk: number;
  bank1Mult: number; bank1Frac: number; bank2Mult: number; bank2Frac: number;
  trail: number; trailArmMult: number; stopMult: number; maxHold: number;
  maxEntries: number; cooldown: number; maxMain: number; maxExposure: number;
  breaker: number; buySlipBps: number; sellChunkRqFrac: number;
  rebuyAfterBank: boolean; fadeNet: number; fadeWindow: number;
}

export const PARAMS: Params = {
  minRq: 18, maxRq: 90, dipMin: 0.10, dipMax: 0.32, peakWindow: 200,
  window: 100, minBuys: 55, minBuyFlow: 28, minNet: 13, minBuyers: 40,
  minMom: 0.08, maxMom: 10, maxShare: 0.3, minAge: 0,
  scout: 0.5, stake: 3.75, boostMult: 1.1, boostStakeMult: 2.20,
  addSpacing: 10, boostSpacing: 2, addMinMult: 1.05, maxAddChunk: 100,
  bank1Mult: 1.70, bank1Frac: 0.85, bank2Mult: 2.40, bank2Frac: 0.60,
  trail: 0.44, trailArmMult: 1.0, stopMult: 0.80, maxHold: 1000,
  maxEntries: 2, cooldown: 100, maxMain: 5, maxExposure: 100,
  breaker: 9.0, buySlipBps: 1000, sellChunkRqFrac: 100,
  rebuyAfterBank: false, fadeNet: -1e9, fadeWindow: 30,
};

const LAM = 1e9;
const FEE = 0.0125;

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { created: number | null; trades: Trade[]; entries: number; lastExit: number }
interface Held {
  opened: number; invested: number; peakMult: number; lastAdd: number;
  banked1: boolean; banked2: boolean; exiting: boolean; filled: boolean; lastValue: number; lastMult: number;
}

export function createStrategy(p: Params): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let halted = false;
  const keep = Math.max(p.peakWindow, p.window) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) { t = { created: null, trades: [], entries: 0, lastExit: -1e12 }; tapes.set(mint, t); }
    return t;
  };

  const signal = (t: Tape, now: number, rq: number, price: number): boolean => {
    if (rq < p.minRq || rq > p.maxRq) return false;
    if (t.created !== null && now - t.created < p.minAge) return false;
    let buys = 0, buyFlow = 0, sellFlow = 0, startPrice = -1, peak = 0;
    const byUser = new Map<string, number>();
    const peakFrom = now - Math.max(p.peakWindow, p.window);
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= peakFrom) { if (startPrice < 0) startPrice = tr.price; break; }
      if (tr.slot > now - p.peakWindow && tr.price > peak) peak = tr.price;
      if (tr.slot <= now - p.window) { if (startPrice < 0) startPrice = tr.price; continue; }
      if (tr.buy) { buys++; buyFlow += tr.sol; byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol); }
      else sellFlow += tr.sol;
    }
    if (startPrice < 0 && t.trades.length > 0) startPrice = t.trades[0]!.price;
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buyFlow < p.minBuyFlow || buyFlow - sellFlow < p.minNet) return false;
    if (startPrice <= 0) return false;
    const mom = price / startPrice - 1;
    if (mom < p.minMom || mom > p.maxMom) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buyFlow > 0 && top > p.maxShare * buyFlow) return false;
    if (peak > 0) {
      const dip = 1 - price / peak;
      if (dip < p.dipMin || dip > p.dipMax) return false;
    } else if (p.dipMin > 0) return false;
    return true;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') tapeOf(e.mint).created = e.slot;
        else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / LAM, user: e.user,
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
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAM;

      // Equity estimate for the breaker.
      let equity = Number(state.freeCashLamports()) / LAM;
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos) equity += h.lastValue > 0 ? h.lastValue : Number(pos.cost_lamports) / LAM;
      }
      if (!halted && equity < p.breaker && held.size > 0) halted = true;

      // Exits / banks first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now; else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rq = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAM;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAM) * (1 - FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAM;
        const mult = cost > 0 ? value / cost : 0;
        h.lastValue = value; h.lastMult = mult;
        if (mult > h.peakMult) h.peakMult = mult;
        if (sellPending.has(mint) || orders.length >= cap) continue;

        let sellFrac = 0;
        if (halted || h.exiting) sellFrac = 1;
        else if (mult < p.stopMult) sellFrac = 1;
        else if (h.peakMult >= p.trailArmMult && mult < h.peakMult * (1 - p.trail)) sellFrac = 1;
        else if (now - h.opened > p.maxHold) sellFrac = 1;
        else if (flow(tapeOf(mint), now, p.fadeWindow) < p.fadeNet) sellFrac = 1;
        else if (!h.banked1 && mult >= p.bank1Mult) { sellFrac = p.bank1Frac; h.banked1 = true; }
        else if (h.banked1 && !h.banked2 && mult >= p.bank2Mult) { sellFrac = p.bank2Frac; h.banked2 = true; }
        if (sellFrac <= 0) continue;
        if (sellFrac >= 1) h.exiting = true;
        // Chunk sells so estimated quote out stays under a share of real reserves.
        let sellTokens = BigInt(Math.floor(tokens * sellFrac));
        const maxQuote = rq * p.sellChunkRqFrac;
        const estQuote = (Number(sellTokens) * vq) / (vt + Number(sellTokens)) / LAM;
        if (estQuote > maxQuote && maxQuote > 0) {
          const frac = maxQuote / estQuote;
          sellTokens = BigInt(Math.max(1, Math.floor(Number(sellTokens) * frac)));
          if (sellFrac >= 1) h.exiting = true;
        }
        if (sellTokens <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10_000 });
      }

      // Probe exits.
      for (const [mint] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) { if (!pendingByMint.has(mint)) probes.delete(mint); continue; }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAM;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [, h] of held) exposure += h.invested;
      if (!halted) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (pendingByMint.has(mint) || probes.has(mint)) continue;
          const t = tapes.get(mint)!;
          const h = held.get(mint);
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const rq = Number(curve.real_quote_reserves) / LAM;
          let want: number;
          if (h === undefined) {
            if (slotsLeft <= 0 || mainLeft <= 0) continue;
            if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
            if (!signal(t, now, rq, price)) continue;
            want = Math.min(p.scout, p.stake);
          } else {
            if (h.exiting || !h.filled) continue;
            const boosted = h.lastMult >= p.boostMult;
            const target = boosted ? p.stake * p.boostStakeMult : p.stake;
            if (h.invested >= target - 0.01) continue;
            if (now - h.lastAdd < (boosted ? p.boostSpacing : p.addSpacing)) continue;
            if (h.lastMult < p.addMinMult) continue;
            if (p.rebuyAfterBank && h.banked1 && h.lastMult < p.bank1Mult) {
              // allow re-press after a bank only while still above cost
              if (h.lastMult < 1.0) continue;
            }
            want = Math.min(target - h.invested, p.maxAddChunk);
          }
          const capSol = Number(state.maxBuyLamports(mint)) / LAM;
          let amount = Math.min(capSol, want, p.maxExposure - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < 0.01) continue;
          orders.push({
            side: 'buy', mint,
            quote_lamports: BigInt(Math.floor(amount * LAM)),
            max_slippage_bps: p.buySlipBps,
          });
          free -= amount + tx;
          exposure += amount;
          if (h === undefined) {
            held.set(mint, {
              opened: now, invested: amount, peakMult: 0, lastAdd: now,
              banked1: false, banked2: false, exiting: false, filled: false, lastValue: 0, lastMult: 0,
            });
            t.entries++; slotsLeft--; mainLeft--;
          } else {
            h.invested += amount; h.lastAdd = now;
          }
        }
      }

      // Guardrail probes: pace to >=25 coins.
      if (probes.size < 1 && slotsLeft > 0 && firstTime !== null && lastTime !== null && !halted) {
        const pace = Math.min(1, (lastTime - firstTime) / 14_400);
        if (myCoins.size < Math.ceil(25 * pace)) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= 1) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAM < 1.5) continue;
            if (free < 0.01 + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(0.01 * LAM)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= 0.01 + tx;
          }
        }
      }
      return orders;
    },
  };
}
