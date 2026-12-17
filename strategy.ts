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
  dipMax: number;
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
  /** Slippage (bps) on buys and sells. */
  buySlip: number;
  sellSlip: number;
}

export const DEFAULTS: Settings = {
  tapeCap: 400,
  dipWindow: 1200,
  dipMin: 0.3,
  dipMax: 0.6,
  minReal: 5_000_000_000n,
  maxReal: 80_000_000_000n,
  flowTrades: 6,
  minBuys: 3,
  minAge: 300,
  dipSize: 50_000_000n,
  dipMax: 100_000_000n,
  maxDip: 2,
  takeProfitBps: 1200,
  stopLossBps: 900,
  maxHold: 400,
  cooldown: 250,
  maxEntries: 2,
  probeSize: 10_000_000n,
  probeTargetCoins: 21,
  maxProbes: 2,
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
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  kind: 'dip' | 'probe';
  opened: number;
  invested: bigint;
  peakValue: bigint;
  exiting: boolean;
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
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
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
      const value = CurveGuard.sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) - tx;
      if (value > h.peakValue) h.peakValue = value;
      const cost = pos.cost_lamports;
      let exit = h.exiting;
      if (!exit && value * BPS >= cost * BigInt(10_000 + this.s.takeProfitBps)) exit = true;
      if (!exit && value * BPS <= cost * BigInt(10_000 - this.s.stopLossBps)) exit = true;
      if (!exit && now - h.opened > this.s.maxHold) exit = true;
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
    for (const [, h] of this.held) {
      if (h.kind === 'dip') dipOpen++;
      else probesOpen++;
    }
    let probeSlots = Math.min(this.s.maxProbes - probesOpen, slotsLeft);
    let dipSlots = Math.min(this.s.maxDip - dipOpen, slotsLeft);

    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (state.positions.has(mint) || pendingByMint.has(mint) || this.held.has(mint)) continue;
      const t = this.tapes.get(mint)!;
      const rq = curve.real_quote_reserves;

      // Probe book first: cheapest way to reach the distinct-coin guardrail.
      if (!this.probed.has(mint) && this.probed.size + this.heldProbeCount() < this.s.probeTargetCoins && probeSlots > 0) {
        const need = (this.s.probeSize * BPS) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
        if (rq >= need + need / 5n && free > this.s.probeSize + tx) {
          orders.push({ side: 'buy', mint, quote_lamports: this.s.probeSize, max_slippage_bps: this.s.buySlip, client_id: `p${this.seq++}` });
          this.held.set(mint, { kind: 'probe', opened: now, invested: this.s.probeSize, peakValue: 0n, exiting: false });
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
      if (dd < this.s.dipMin || dd > this.s.dipMax) continue;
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
      this.held.set(mint, { kind: 'dip', opened: now, invested: amount, peakValue: 0n, exiting: false });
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
}
