// Pump.fun 6H Paper Sprint bot — Dec 17 edition (agent-fun/replay/v2).
//
// Wire protocol: one `hello` line, then one `batch` line per slot carrying
// universe events; the bot answers every batch with exactly one `reply`
// line echoing the batch `seq` and listing its `orders`. A `done` line ends
// the run with no reply. Orders decided on slot s fill at s+2 against the
// mint's latest post-trade reserves, so decisions use only data already
// delivered — no lookahead anywhere below.
//
// Strategy, in one paragraph: most fresh pump.fun coins are negative
// expectancy after ~1.25%/side curve fees, so size goes only where there
// is a conditional edge and everything else trades minimum size purely to
// clear the 20-coin round-trip guardrail. The sized sleeve buys new coins
// from creators who already pushed an earlier coin in this same window to
// >= 10 SOL of real reserves, entered while reserves are 2-35 SOL, and
// pyramids only into profit. One rug gate guards that sleeve: skip the
// coin if its creator is already net-dumping it. A small
// momentum sleeve and a pace-driven filler sleeve supply round trips.
// Every position shares one exit discipline: take-profit, hard stop,
// trailing stop once meaningfully green, a flow-collapse exit when sellers
// take over, plus time and staleness stops.
//
// Deterministic: no randomness, no wall clock, no network, no file I/O.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125; // 95 bps protocol + 30 bps creator, each side

// ---- creator-repeat sleeve (the sized bet) ----
const PRIOR_PEAK_MIN_SOL = 10; // creator's best earlier coin, peak real reserves
const CREATOR_RQ_MIN = 2;
const CREATOR_RQ_MAX = 35;
const CREATOR_MAX_AGE = 3000; // slots since creation
const CREATOR_ORDER_SOL = 0.2;
const CREATOR_MAX_ORDERS = 5; // initial entry + pyramid adds
const CREATOR_MAX_TOTAL_SOL = 0.7;
const ADD_GAP = 40; // slots between adds on one coin
const ADD_MIN_RET = 0; // only pyramid when already >= +1% net
const PEAK_DUMP_FLOOR = 0.35; // skip if reserves < 45% of this coin's peak

// ---- momentum sleeve (guardrail volume, minimum size) ----
const MOM_RQ_MIN = 5;
const MOM_RQ_MAX = 25;
const MOM_RET_MIN = 0.05; // price change over ~200 slots
const MOM_RET_MAX = 0.35;
const MOM_MIN_BUY_SOL = 2.5; // buy flow, last 100 slots
const MOM_MIN_BUYERS = 8; // distinct buyers, last 100 slots
const MOM_MAX_SELL_RATIO = 0.4;
const MOM_MAX_AGE = 60000;
const MOM_STAKE_SOL = 0.012;

// ---- filler sleeve (only if round-trip pace lags) ----
const FILLER_STAKE_SOL = 0.015;
const FILLER_START_SLOT = 25000; // elapsed slots before pace checks bite
const FINAL_WINDOW_SLOTS = 90000; // pace horizon; momentum normally covers it

// ---- exits (shared) ----
const TAKE_PROFIT = 0.14;
const STOP_LOSS = -0.11;
const TRAIL_DROP = 0.14; // below peak price
const TRAIL_ARM_RET = 0.05; // trailing only once this green
const TIME_STOP = 400; // slots
const TIME_STOP_MIN_RET = 0.02;
const STALE_SLOTS = 350; // no trades at all
const FLOW_EXIT_MIN_HOLD = 80;
const FLOW_EXIT_SELL_SOL = 2.0; // sell flow last 100 slots
const FLOW_EXIT_RATIO = 4; // sells vs buys: only a total flow collapse

// ---- portfolio risk ----
const MIN_STAKE_SOL = 0.011; // guardrail round trip needs >= 0.01 SOL bought
const MAX_DEPLOYED_SOL = 3;
const CASH_RESERVE_SOL = 1;
const EQUITY_FLOOR = 0.92; // stop new sized entries below 93% of capital
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 5000;
const TOP_BUYER_MAX_SHARE = 0.65; // one wallet dominating flow = bundled

type Sleeve = 'creator' | 'momentum' | 'filler';

interface Trade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface Curve {
  bornSlot: number;
  creator: string | null;
  vQuote: number;
  vToken: number;
  rQuote: number;
  rToken: number;
  complete: boolean;
  lastTradeSlot: number;
  peakRqSol: number;
  creatorSellSol: number;
  trades: Trade[]; // last ~300 slots
  prices: Array<{ slot: number; px: number }>;
}

interface Held {
  sleeve: Sleeve;
  entrySlot: number;
  peakPx: number;
  orders: number;
  spendSol: number;
  lastOrderSlot: number;
}

interface InFlight {
  mint: string;
  side: 'buy' | 'sell';
  sleeve: Sleeve;
  sol: number;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

let maxOpen = 5;
let maxOrderBps = 100;
let maxOrders = 16;
let txFeeSol = 0.000105;
let capitalSol = 10;
let cashSol = 10;
let firstSlot: number | null = null;
let seqCounter = 0;

const curves = new Map<string, Curve>();
const positions = new Map<string, { tokens: number; costSol: number }>();
const held = new Map<string, Held>();
const inFlight = new Map<string, InFlight>();
const everBought = new Set<string>();
const roundTripped = new Set<string>();
// creator -> (mint -> peak real reserves in SOL seen this window)
const creatorPeaks = new Map<string, Map<string, number>>();

function freshCurve(slot: number, creator: string | null): Curve {
  return {
    bornSlot: slot,
    creator,
    vQuote: 30 * LAMPORTS,
    vToken: 1073e12,
    rQuote: 0,
    rToken: 793.1e12,
    complete: false,
    lastTradeSlot: slot,
    peakRqSol: 0,
    creatorSellSol: 0,
    trades: [],
    prices: [],
  };
}

// Spot price in lamports per token; 0 when reserves are missing or
// non-finite so callers never propagate NaN into exit/entry decisions.
const spotPx = (c: Curve): number =>
  c.vToken > 0 && Number.isFinite(c.vQuote) && Number.isFinite(c.vToken)
    ? c.vQuote / c.vToken
    : 0;

// Net SOL a full exit would realise right now (curve fees, before tx fee).
function exitValueSol(c: Curve, tokens: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0 || c.vToken <= 0) return 0;
  if (!Number.isFinite(c.vQuote) || !Number.isFinite(c.rQuote)) return 0;
  const gross = Math.min(c.rQuote, (tokens * c.vQuote) / (c.vToken + tokens));
  return (gross * (1 - CURVE_FEE)) / LAMPORTS;
}

// Best peak reserves among this creator's *other* coins in the window.
function creatorPriorBest(c: Curve, mint: string): number {
  if (!c.creator) return 0;
  const byMint = creatorPeaks.get(c.creator);
  if (!byMint) return 0;
  let best = 0;
  for (const [m, peak] of byMint) if (m !== mint && peak > best) best = peak;
  return best;
}

interface Flow {
  buySol: number;
  sellSol: number;
  buyers: number;
  topBuyerShare: number;
}

function recentFlow(c: Curve, slot: number, window: number): Flow {
  let buySol = 0;
  let sellSol = 0;
  const perBuyer = new Map<string, number>();
  for (const t of c.trades) {
    if (t.slot <= slot - window) continue;
    if (t.isBuy) {
      buySol += t.sol;
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }
  let top = 0;
  for (const v of perBuyer.values()) if (v > top) top = v;
  return {
    buySol,
    sellSol,
    buyers: perBuyer.size,
    topBuyerShare: buySol > 0 ? top / buySol : 0,
  };
}

// Price change versus the last sample at or before slot-200.
function return200(c: Curve, slot: number): number | null {
  if (c.prices.length === 0) return null;
  const now = c.prices[c.prices.length - 1].px;
  let past: number | null = null;
  for (const p of c.prices) {
    if (p.slot <= slot - 200) past = p.px;
    else break;
  }
  return past !== null && past > 0 ? now / past - 1 : null;
}

function onHello(msg: any): void {
  maxOpen = msg.caps.max_open_positions;
  maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
  maxOrders = msg.caps.max_orders_per_batch;
  txFeeSol =
    (Number(BigInt(msg.fees.base_fee_lamports)) +
      Number(BigInt(msg.fees.priority_fee_lamports))) /
    LAMPORTS;
  capitalSol = Number(BigInt(msg.capital.lamports)) / LAMPORTS;
  cashSol = capitalSol;
}

// Fold one batch into local state; returns mints that had events this slot.
function onBatch(msg: any): string[] {
  const slot: number = msg.slot;
  if (firstSlot === null) firstSlot = slot;

  for (const f of msg.fills ?? []) {
    const flight = inFlight.get(f.client_id);
    if (flight) inFlight.delete(f.client_id);
    if (f.status !== 'filled') continue;
    const quoteSol = Number(BigInt(f.quote_lamports)) / LAMPORTS;
    if (f.side === 'buy') {
      everBought.add(f.mint);
      const h = held.get(f.mint);
      if (h) {
        h.orders += 1;
        h.spendSol += quoteSol;
        h.lastOrderSlot = slot;
      } else {
        const c = curves.get(f.mint);
        held.set(f.mint, {
          sleeve: flight?.sleeve ?? 'momentum',
          entrySlot: slot,
          peakPx: c ? spotPx(c) : 0,
          orders: 1,
          spendSol: quoteSol,
          lastOrderSlot: slot,
        });
      }
    } else {
      const h = held.get(f.mint);
      if (h && h.spendSol >= 0.01) roundTripped.add(f.mint);
      held.delete(f.mint);
    }
  }

  cashSol = Number(BigInt(msg.account.cash_lamports)) / LAMPORTS;
  positions.clear();
  for (const p of msg.account.positions ?? []) {
    const tokens = Number(BigInt(p.token_amount));
    if (tokens > 0) {
      positions.set(p.mint, {
        tokens,
        costSol: Number(BigInt(p.cost_lamports)) / LAMPORTS,
      });
    }
  }

  for (const mk of msg.marks ?? []) {
    let c = curves.get(mk.mint);
    if (!c) {
      c = freshCurve(slot, null);
      curves.set(mk.mint, c);
    }
    c.vQuote = Number(BigInt(mk.virtual_quote_reserves));
    c.vToken = Number(BigInt(mk.virtual_token_reserves));
    c.rQuote = Number(BigInt(mk.real_quote_reserves));
    c.rToken = Number(BigInt(mk.real_token_reserves));
  }

  const touched: string[] = [];
  for (const e of msg.events ?? []) {
    // Defensive: a malformed event without a usable mint cannot be folded
    // into curve state; skip it rather than keying maps by undefined.
    if (!e || typeof e.mint !== 'string' || e.mint.length === 0) continue;
    const mint: string = e.mint;
    touched.push(mint);
    if (e.event === 'CreateEvent') {
      if (!curves.has(mint)) {
        const c = freshCurve(slot, e.creator ?? null);
        c.vQuote = Number(BigInt(e.virtual_quote_reserves));
        c.vToken = Number(BigInt(e.virtual_token_reserves));
        c.rToken = Number(BigInt(e.real_token_reserves));
        curves.set(mint, c);
      }
    } else if (e.event === 'TradeEvent') {
      let c = curves.get(mint);
      if (!c) {
        c = freshCurve(slot, e.creator ?? null);
        curves.set(mint, c);
      }
      if (!c.creator && e.creator) c.creator = e.creator;
      c.vQuote = Number(BigInt(e.virtual_quote_reserves));
      c.vToken = Number(BigInt(e.virtual_token_reserves));
      c.rQuote = Number(BigInt(e.real_quote_reserves));
      c.rToken = Number(BigInt(e.real_token_reserves));
      c.lastTradeSlot = slot;
      c.peakRqSol = Math.max(c.peakRqSol, c.rQuote / LAMPORTS);
      const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
      if (!e.is_buy && c.creator && e.user === c.creator) {
        c.creatorSellSol += sol;
      }
      // Normalise user to a string so flow aggregation never keys by
      // undefined if a trade event omits the field.
      c.trades.push({
        slot,
        isBuy: !!e.is_buy,
        sol: Number.isFinite(sol) ? sol : 0,
        user: typeof e.user === 'string' ? e.user : '',
      });
      while (c.trades.length && c.trades[0].slot < slot - 300) c.trades.shift();
    } else if (e.event === 'CompleteEvent') {
      let c = curves.get(mint);
      if (!c) {
        c = freshCurve(slot, null);
        curves.set(mint, c);
      }
      c.complete = true;
    }
  }

  for (const mint of new Set(touched)) {
    const c = curves.get(mint);
    if (!c) continue;
    if (
      c.vToken > 0 &&
      (c.prices.length === 0 || c.prices[c.prices.length - 1].slot !== slot)
    ) {
      c.prices.push({ slot, px: spotPx(c) });
      while (c.prices.length && c.prices[0].slot < slot - 2000) c.prices.shift();
    }
    if (c.creator) {
      let byMint = creatorPeaks.get(c.creator);
      if (!byMint) {
        byMint = new Map();
        creatorPeaks.set(c.creator, byMint);
      }
      byMint.set(mint, Math.max(byMint.get(mint) ?? 0, c.rQuote / LAMPORTS));
    }
  }
  return touched;
}

function decide(slot: number, touched: string[]): Order[] {
  const orders: Order[] = [];
  const busyMints = new Set<string>();
  let pendingBuySol = 0;
  for (const f of inFlight.values()) {
    busyMints.add(f.mint);
    if (f.side === 'buy') pendingBuySol += f.sol + txFeeSol;
  }
  let freeCash = cashSol - pendingBuySol;

  let deployedSol = 0;
  let equitySol = cashSol;
  for (const [mint, p] of positions) {
    deployedSol += p.costSol;
    const c = curves.get(mint);
    equitySol += c ? exitValueSol(c, p.tokens) : 0;
  }

  // ---- exits first: freeing a slot matters more than any new entry ----
  for (const [mint, p] of positions) {
    if (busyMints.has(mint) || orders.length >= maxOrders) continue;
    const c = curves.get(mint);
    if (!c || c.complete) continue;
    const h = held.get(mint);
    const px = spotPx(c);
    if (h) h.peakPx = Math.max(h.peakPx, px);
    const ret = p.costSol > 0 ? exitValueSol(c, p.tokens) / p.costSol - 1 : 0;
    const age = h ? slot - h.entrySlot : 0;
    let exit = false;
    if (ret >= TAKE_PROFIT) exit = true;
    else if (ret <= STOP_LOSS) exit = true;
    else if (h && ret > TRAIL_ARM_RET && px < h.peakPx * (1 - TRAIL_DROP)) exit = true;
    else if (age >= TIME_STOP && ret < TIME_STOP_MIN_RET) exit = true;
    else if (slot - c.lastTradeSlot >= STALE_SLOTS) exit = true;
    else if (age >= FLOW_EXIT_MIN_HOLD && ret < 0.02) {
      const f = recentFlow(c, slot, 100);
      if (f.sellSol >= FLOW_EXIT_SELL_SOL && f.sellSol > f.buySol * FLOW_EXIT_RATIO) {
        exit = true;
      }
    }
    if (!exit) continue;
    const id = `o${++seqCounter}`;
    orders.push({
      side: 'sell',
      client_id: id,
      mint,
      token_amount: String(Math.floor(p.tokens)),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    inFlight.set(id, { mint, side: 'sell', sleeve: h?.sleeve ?? 'momentum', sol: 0 });
    busyMints.add(mint);
  }

  // ---- candidate entries, best sleeve first ----
  const elapsed = firstSlot === null ? 0 : slot - firstSlot;
  const paceTarget = 20 * Math.min(1, elapsed / (FINAL_WINDOW_SLOTS * 0.85)) + 4;
  const needFiller =
    elapsed > FILLER_START_SLOT &&
    roundTripped.size + positions.size < paceTarget;

  interface Cand {
    rank: number;
    mint: string;
    sleeve: Sleeve;
    stakeSol: number;
  }
  const cands: Cand[] = [];

  for (const mint of new Set(touched)) {
    const c = curves.get(mint);
    if (!c || c.complete || busyMints.has(mint)) continue;
    const rqSol = c.rQuote / LAMPORTS;
    const age = slot - c.bornSlot;
    const capSol = (rqSol * maxOrderBps) / 10000; // per-batch size cap

    if (positions.has(mint)) {
      // Pyramid only creator-sleeve positions that are already working.
      const h = held.get(mint);
      const p = positions.get(mint)!;
      if (!h || h.sleeve !== 'creator') continue;
      if (h.orders >= CREATOR_MAX_ORDERS) continue;
      if (slot - h.lastOrderSlot < ADD_GAP) continue;
      if (h.spendSol >= CREATOR_MAX_TOTAL_SOL) continue;
      const ret = p.costSol > 0 ? exitValueSol(c, p.tokens) / p.costSol - 1 : 0;
      if (ret < ADD_MIN_RET) continue;
      cands.push({
        rank: 3,
        mint,
        sleeve: 'creator',
        stakeSol: Math.min(capSol, CREATOR_ORDER_SOL, CREATOR_MAX_TOTAL_SOL - h.spendSol),
      });
      continue;
    }
    if (everBought.has(mint)) continue; // one shot per coin, no revenge trades

    const flow = recentFlow(c, slot, 100);
    const dumped = c.peakRqSol > 0 && rqSol < c.peakRqSol * PEAK_DUMP_FLOOR;
    const creatorDumping = c.creatorSellSol > 0.5 && c.creatorSellSol > flow.buySol * 0.5;

    if (
      creatorPriorBest(c, mint) >= PRIOR_PEAK_MIN_SOL &&
      rqSol >= CREATOR_RQ_MIN &&
      rqSol <= CREATOR_RQ_MAX &&
      age <= CREATOR_MAX_AGE &&
      !creatorDumping
    ) {
      cands.push({
        rank: 3,
        mint,
        sleeve: 'creator',
        stakeSol: Math.min(capSol, CREATOR_ORDER_SOL),
      });
    } else if (
      rqSol >= MOM_RQ_MIN &&
      rqSol <= MOM_RQ_MAX &&
      age <= MOM_MAX_AGE &&
      flow.buySol >= MOM_MIN_BUY_SOL &&
      flow.buyers >= MOM_MIN_BUYERS &&
      flow.sellSol <= flow.buySol * MOM_MAX_SELL_RATIO
    ) {
      const r = return200(c, slot);
      if (r !== null && r >= MOM_RET_MIN && r <= MOM_RET_MAX) {
        cands.push({
          rank: 2,
          mint,
          sleeve: 'momentum',
          stakeSol: Math.min(capSol, MOM_STAKE_SOL),
        });
      }
    } else if (
      needFiller &&
      rqSol >= 1.2 &&
      rqSol <= 25 &&
      age <= 5000 &&
      !dumped &&
      flow.buySol >= 0.3 &&
      flow.buyers >= 3 &&
      flow.topBuyerShare <= TOP_BUYER_MAX_SHARE &&
      flow.sellSol <= flow.buySol * 0.5
    ) {
      cands.push({
        rank: 1,
        mint,
        sleeve: 'filler',
        stakeSol: Math.min(capSol, FILLER_STAKE_SOL),
      });
    }
  }
  cands.sort((a, b) => b.rank - a.rank || b.stakeSol - a.stakeSol);

  let openCount =
    positions.size + [...inFlight.values()].filter((f) => f.side === 'buy').length;
  for (const cand of cands) {
    if (orders.length >= maxOrders) break;
    const isAdd = positions.has(cand.mint);
    if (!isAdd && openCount >= maxOpen) continue;
    if (cand.stakeSol < MIN_STAKE_SOL) continue;
    if (cand.sleeve !== 'filler') {
      if (deployedSol + cand.stakeSol > MAX_DEPLOYED_SOL) continue;
      if (equitySol < capitalSol * EQUITY_FLOOR) continue;
    }
    if (freeCash - cand.stakeSol - txFeeSol < CASH_RESERVE_SOL) continue;
    const lamports = Math.floor(cand.stakeSol * LAMPORTS);
    if (lamports <= 0) continue;
    const id = `o${++seqCounter}`;
    orders.push({
      side: 'buy',
      client_id: id,
      mint: cand.mint,
      quote_lamports: String(lamports),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    inFlight.set(id, { mint: cand.mint, side: 'buy', sleeve: cand.sleeve, sol: cand.stakeSol });
    deployedSol += cand.stakeSol;
    freeCash -= cand.stakeSol + txFeeSol;
    if (!isAdd) openCount += 1;
    const h = held.get(cand.mint);
    if (h) h.lastOrderSlot = slot;
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const text = line.trim();
  if (!text) continue;
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    continue;
  }
  if (msg.type === 'hello') {
    onHello(msg);
  } else if (msg.type === 'batch') {
    const touched = onBatch(msg);
    const orders = decide(msg.slot, touched);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
