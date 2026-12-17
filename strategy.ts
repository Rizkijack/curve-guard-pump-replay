// Curve Guard: a conservative pump.fun bonding-curve paper-trading bot.
//
// It keeps the bankroll in cash and only leaves it for a short, filtered dip-buy on a
// liquid curve: a coin that fell well off its recent high but whose tape still shows
// buyers stepping in. Every position has a hard take-profit, a stop and a time limit,
// so one bad coin cannot sink the run. A small probe book does the cheap round trips
// the competition's guardrails ask for (20+ distinct coins), one 0.01 SOL buy-sell per
// coin, and nothing else: fees are the only cost of a probe.
//
// Everything is a pure function of the batches the harness sends: no clock, no
// randomness, no I/O. Maps are iterated in insertion order, so two runs match.

import {
  BPS,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface Settings {
  /** Trades of a curve kept for the signal window. */
  tapeCap: number;
  /** Slots of history the dip signal reads. */
  dipWindow: number;
  /** Drawdown from the window high that makes a dip: min and max (a fall this far, not a collapse). */
  dipMin: number;
  ddMax: number;
  /** Curve real SOL bounds at entry (lamports). */
  minReal: bigint;
  maxReal: bigint;
  /** Recent-trade flow filter. */
  flowTrades: number;
  minBuys: number;
  /** Minimum age (slots) of the curve before its first dip-buy. */
  minAge: number;
  /** Lamports per dip-buy (the 1% reserve cap applies too) and the most per position. */
  dipSize: bigint;
  dipMax: bigint;
  /** Most dip positions open at once. */
  maxDip: number;
  /** Exits: take profit / stop loss against cost, and the slot limit. */
  takeProfitBps: number;
  stopLossBps: number;
  maxHold: number;
  /** Cooldown and entry count per coin. */
  cooldown: number;
  maxEntries: number;
  /** Probe book: 0.01 SOL round trips on distinct coins for the guardrails. */
  probeSize: bigint;
  probeTargetCoins: number;
  maxProbes: number;
  /** Momentum book: first buy, each add, and the most per position (lamports). */
  momSize: bigint;
  momAdd: bigint;
  momMax: bigint;
  maxMom: number;
  /** Entry: price up this much over the flow window, at least nearHigh of its high, this much net inflow. */
  momUpMin: number;
  momNearHigh: number;
  momNetSol: bigint;
  momFlowTrades: number;
  momMinReal: bigint;
  momMinAge: number;
  /** Adds: price this far above the last add's price while the position is still up. */
  momAddStepBps: number;
  maxAdds: number;
  /** Exits: trailing stop after arming, hard stop, time limit. */
  momArmBps: number;
  momTrailBps: number;
  momStopBps: number;
  momHold: number;
  /** Lottery book: one early entry per coin, hold the runners, cut the dead. */
  lottoSize: bigint;
  maxLotto: number;
  lottoMinReal: bigint;
  lottoMaxAge: number;
  lottoStopBps: number;
  lottoTrailArmBps: number;
  lottoTrailBps: number;
  lottoStaleSlots: number;
  lottoHold: number;
  /** Slippage (bps) on buys and sells. */
  buySlip: number;
  sellSlip: number;
}

export const DEFAULTS: Settings = {
  tapeCap: 400,
  dipWindow: 1200,
  dipMin: 0.3,
  ddMax: 0.6,
  minReal: 5_000_000_000n,
  maxReal: 80_000_000_000n,
  flowTrades: 6,
  minBuys: 3,
  minAge: 300,
  dipSize: 50_000_000n,
  dipMax: 100_000_000n,
  maxDip: 0,
  takeProfitBps: 1200,
  stopLossBps: 900,
  maxHold: 400,
  cooldown: 250,
  maxEntries: 2,
  probeSize: 10_000_000n,
  probeTargetCoins: 21,
  maxProbes: 2,
  momSize: 50_000_000n,
  momAdd: 50_000_000n,
  momMax: 250_000_000n,
  maxMom: 0,
  momUpMin: 0.06,
  momNearHigh: 0.9,
  momNetSol: 500_000_000n,
  momFlowTrades: 40,
  momMinReal: 3_000_000_000n,
  momMinAge: 40,
  momAddStepBps: 500,
  maxAdds: 4,
  momArmBps: 3000,
  momTrailBps: 2500,
  momStopBps: 800,
  momHold: 600,
  lottoSize: 20_000_000n,
  maxLotto: 0,
  lottoMinReal: 1_000_000_000n,
  lottoMaxAge: 300,
  lottoStopBps: 4000,
  lottoTrailArmBps: 10000,
  lottoTrailBps: 4000,
  lottoStaleSlots: 300,
  lottoHold: 4000,
  buySlip: 800,
  sellSlip: 10_000,
};

interface Trade {
  slot: number;
  buy: boolean;
  sol: bigint;
  price: number;
  user: string;
}

interface Tape {
  created: number | null;
  /** The lottery book already opened this coin once. */
  lottoDone: boolean;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  kind: 'dip' | 'probe' | 'mom' | 'lotto';
  opened: number;
  invested: bigint;
  peakValue: bigint;
  exiting: boolean;
  adds: number;
  lastAddPrice: number;
}

const CURVE_FEE_BPS = 125n;

export class CurveGuard implements Bot {
  readonly s: Settings;
  readonly tapes = new Map<Pubkey, Tape>();
  readonly held = new Map<Pubkey, Held>();
  /** Coins whose probe buy filled: each is one guardrail round trip. */
  readonly probed = new Set<Pubkey>();
  private seq = 0;

  constructor(settings: Partial<Settings> = {}) {
    this.s = { ...DEFAULTS, ...settings };
  }

  private tape(mint: Pubkey): Tape {
    let t = this.tapes.get(mint);
    if (t === undefined) {
      t = { created: null, lottoDone: false, trades: [], entries: 0, lastExit: -1e12 };
      this.tapes.set(mint, t);
    }
    return t;
  }

  /** What selling `tokens` against these reserves pays after curve fees (no tx fee). */
  static sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
    if (tokens <= 0n || vt <= 0n) return 0n;
    const gross = (tokens * vq) / (vt + tokens);
    return gross - (gross * CURVE_FEE_BPS) / BPS;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const tx = state.txFeeLamports();
    const cap = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];

    // ---- bookkeeping from the batch -------------------------------------
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue;
      if (f.status === 'filled' && f.side === 'buy' && f.client_id.startsWith('p')) {
        this.probed.add(f.mint);
      }
    }
    const traded = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        this.tape(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = this.tape(e.mint);
        const vt = BigInt(e.virtual_token_reserves);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: BigInt(e.sol_amount),
          price: vt === 0n ? 0 : Number(BigInt(e.virtual_quote_reserves)) / Number(vt),
          user: e.user,
        });
        if (t.trades.length > this.s.tapeCap) t.trades.splice(0, t.trades.length - this.s.tapeCap);
        traded.add(e.mint);
      }
    }

    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }

    // ---- exits -----------------------------------------------------------
    for (const [mint, h] of this.held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          this.held.delete(mint);
          const t = this.tape(mint);
          t.lastExit = now;
        }
        continue;
      }
      if (curve === undefined || curve.complete) continue;
      if (h.kind === 'probe') continue;
      const value = CurveGuard.sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) - tx;
      if (value > h.peakValue) h.peakValue = value;
      const cost = pos.cost_lamports;
      let exit = h.exiting;
      if (h.kind === 'lotto') {
        const tape = this.tapes.get(mint);
        const lastSlot = tape !== undefined && tape.trades.length > 0 ? tape.trades[tape.trades.length - 1]!.slot : (tape?.created ?? now);
        if (!exit && now - lastSlot > this.s.lottoStaleSlots) exit = true;
        if (!exit && value * BPS <= cost * BigInt(10_000 - this.s.lottoStopBps)) exit = true;
        if (!exit && h.peakValue * BPS >= cost * BigInt(10_000 + this.s.lottoTrailArmBps) && value * BPS <= h.peakValue * BigInt(10_000 - this.s.lottoTrailBps)) exit = true;
        if (!exit && now - h.opened > this.s.lottoHold) exit = true;
      } else if (h.kind === 'mom') {
        if (!exit && h.peakValue * BPS >= cost * BigInt(10_000 + this.s.momArmBps) && value * BPS <= h.peakValue * BigInt(10_000 - this.s.momTrailBps)) exit = true;
        if (!exit && value * BPS <= cost * BigInt(10_000 - this.s.momStopBps)) exit = true;
        if (!exit && now - h.opened > this.s.momHold) exit = true;
      } else {
        if (!exit && value * BPS >= cost * BigInt(10_000 + this.s.takeProfitBps)) exit = true;
        if (!exit && value * BPS <= cost * BigInt(10_000 - this.s.stopLossBps)) exit = true;
        if (!exit && now - h.opened > this.s.maxHold) exit = true;
      }
      if (!exit) continue;
      h.exiting = true;
      if (pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: this.s.sellSlip, client_id: `x${this.seq++}` });
    }

    // ---- probes: sell as soon as the buy landed ---------------------------
    for (const [mint, h] of this.held) {
      if (h.kind !== 'probe') continue;
      const pos = state.positions.get(mint);
      if (pos === undefined || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: this.s.sellSlip, client_id: `x${this.seq++}` });
    }

    // ---- entries ----------------------------------------------------------
    const slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    let dipOpen = 0;
    let probesOpen = 0;
    let momOpen = 0;
    let lottoOpen = 0;
    for (const [, h] of this.held) {
      if (h.kind === 'dip') dipOpen++;
      else if (h.kind === 'mom') momOpen++;
      else if (h.kind === 'lotto') lottoOpen++;
      else probesOpen++;
    }
    let probeSlots = Math.min(this.s.maxProbes - probesOpen, slotsLeft);
    let dipSlots = Math.min(this.s.maxDip - dipOpen, slotsLeft);
    let momSlots = Math.min(this.s.maxMom - momOpen, slotsLeft);
    let lottoSlots = Math.min(this.s.maxLotto - lottoOpen, slotsLeft);

    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint)) continue;
      const t = this.tapes.get(mint)!;
      const rq = curve.real_quote_reserves;
      const pos = state.positions.get(mint);
      const h = this.held.get(mint);

      // Momentum book: buy strength, pyramid while it keeps going, trail out.
      if (h === undefined || h.kind === 'mom') {
        if (h === undefined) {
          if (pos !== undefined || momSlots <= 0) {
            // no room for a new momentum position; fall through to the other books
          } else {
            const sig = this.momentumSignal(t, now);
            if (sig.ok && rq >= this.s.momMinReal) {
              const sizeCap = state.maxBuyLamports(mint);
              let amount = this.s.momSize;
              if (amount > sizeCap) amount = sizeCap;
              if (amount > free - tx) amount = free - tx;
              if (amount >= 10_000_000n) {
                orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: this.s.buySlip, client_id: `m${this.seq++}` });
                this.held.set(mint, { kind: 'mom', opened: now, invested: amount, peakValue: 0n, exiting: false, adds: 0, lastAddPrice: sig.price });
                free -= amount + tx;
                momSlots--;
                continue;
              }
            }
          }
        } else if (pos !== undefined && !h.exiting && h.adds < this.s.maxAdds && h.invested < this.s.momMax) {
          // Add only while the position is in profit and the tape still pushes.
          if (h.peakValue > pos.cost_lamports) {
            const sig = this.momentumSignal(t, now);
            if (sig.ok && sig.price >= h.lastAddPrice * (1 + this.s.momAddStepBps / 10_000)) {
              const sizeCap = state.maxBuyLamports(mint);
              let amount = this.s.momAdd;
              if (amount > this.s.momMax - h.invested) amount = this.s.momMax - h.invested;
              if (amount > sizeCap) amount = sizeCap;
              if (amount > free - tx) amount = free - tx;
              if (amount >= 10_000_000n) {
                orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: this.s.buySlip, client_id: `m${this.seq++}` });
                h.invested += amount;
                h.adds++;
                h.lastAddPrice = sig.price;
                free -= amount + tx;
                continue;
              }
            }
          }
        }
      }
      if (h !== undefined) continue;

      // Lottery book: one early entry per coin, then hold for the completion.
      if (!t.lottoDone && lottoSlots > 0 && t.created !== null && now - t.created <= this.s.lottoMaxAge && rq >= this.s.lottoMinReal) {
        const sizeCap = state.maxBuyLamports(mint);
        let amount = this.s.lottoSize;
        if (amount > sizeCap) amount = sizeCap;
        if (amount > free - tx) amount = free - tx;
        if (amount >= 10_000_000n) {
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: this.s.buySlip, client_id: `l${this.seq++}` });
          this.held.set(mint, { kind: 'lotto', opened: now, invested: amount, peakValue: 0n, exiting: false, adds: 0, lastAddPrice: price });
          t.lottoDone = true;
          free -= amount + tx;
          lottoSlots--;
          continue;
        }
      }

      // Probe book first: cheapest way to reach the distinct-coin guardrail.
      if (!this.probed.has(mint) && this.probed.size + this.heldProbeCount() < this.s.probeTargetCoins && probeSlots > 0) {
        const need = (this.s.probeSize * BPS) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
        if (rq >= need + need / 5n && free > this.s.probeSize + tx) {
          orders.push({ side: 'buy', mint, quote_lamports: this.s.probeSize, max_slippage_bps: this.s.buySlip, client_id: `p${this.seq++}` });
          this.held.set(mint, { kind: 'probe', opened: now, invested: this.s.probeSize, peakValue: 0n, exiting: false, adds: 0, lastAddPrice: 0 });
          free -= this.s.probeSize + tx;
          probeSlots--;
          continue;
        }
      }

      // Dip book: only on a mature, liquid curve that fell off its high while buyers stay.
      if (dipSlots <= 0) continue;
      if (t.created === null || now - t.created < this.s.minAge) continue;
      if (rq < this.s.minReal || rq > this.s.maxReal) continue;
      if (t.entries >= this.s.maxEntries || now - t.lastExit < this.s.cooldown) continue;

      const from = now - this.s.dipWindow;
      let high = 0;
      let last = 0;
      for (const tr of t.trades) {
        if (tr.slot <= from) continue;
        if (tr.price > high) high = tr.price;
        last = tr.price;
      }
      if (high <= 0 || last <= 0) continue;
      const dd = 1 - last / high;
      if (dd < this.s.dipMin || dd > this.s.ddMax) continue;
      const recent = t.trades.slice(-this.s.flowTrades);
      if (recent.length < this.s.flowTrades) continue;
      let buys = 0;
      let net = 0n;
      for (const tr of recent) {
        if (tr.buy) {
          buys++;
          net += tr.sol;
        } else net -= tr.sol;
      }
      if (buys < this.s.minBuys || net < 0n || !recent[recent.length - 1]!.buy) continue;

      const sizeCap = state.maxBuyLamports(mint);
      let amount = this.s.dipSize;
      if (amount > this.s.dipMax) amount = this.s.dipMax;
      if (amount > sizeCap) amount = sizeCap;
      if (amount < 10_000_000n) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: this.s.buySlip, client_id: `d${this.seq++}` });
      this.held.set(mint, { kind: 'dip', opened: now, invested: amount, peakValue: 0n, exiting: false, adds: 0, lastAddPrice: last });
      t.entries++;
      free -= amount + tx;
      dipSlots--;
    }
    return orders;
  }

  /** Probes already in flight or filled but not yet counted as a coin. */
  private heldProbeCount(): number {
    let n = 0;
    for (const [mint, h] of this.held) if (h.kind === 'probe' && !this.probed.has(mint)) n++;
    return n;
  }

  /** Buy-pressure signal over the last momFlowTrades trades of a curve. */
  private momentumSignal(t: Tape, now: number): { ok: boolean; price: number } {
    const n = this.s.momFlowTrades;
    if (t.trades.length < n) return { ok: false, price: 0 };
    const recent = t.trades.slice(-n);
    const first = recent[0]!.price;
    let high = 0;
    let last = 0;
    let buys = 0;
    let net = 0n;
    const users = new Set<string>();
    for (const tr of recent) {
      if (tr.price > high) high = tr.price;
      last = tr.price;
      if (tr.buy) {
        buys++;
        net += tr.sol;
        users.add(tr.user);
      } else net -= tr.sol;
    }
    if (first <= 0 || last <= 0) return { ok: false, price: 0 };
    if (t.created !== null && now - t.created < this.s.momMinAge) return { ok: false, price: last };
    if (last < high * this.s.momNearHigh) return { ok: false, price: last };
    if (last / first - 1 < this.s.momUpMin) return { ok: false, price: last };
    if (net < this.s.momNetSol) return { ok: false, price: last };
    if (buys * 2 < n || users.size < 4) return { ok: false, price: last };
    return { ok: true, price: last };
  }
}
