// Synthetic protocol test for main.ts (agent-fun/replay/v2).
// Feeds hello/batch/done lines and checks: one reply per batch echoing seq,
// orders within caps, a creator-repeat coin bought at the 1% size cap, a
// dumped creator coin skipped, and a take-profit exit firing.
// Run: node test.mjs
import { spawn } from 'node:child_process';
import assert from 'node:assert';

const hello = {
  type: 'hello',
  protocol: 'agent-fun/replay/v2',
  seed: '7',
  capital: { lamports: '10000000000' },
  caps: {
    max_open_positions: 5,
    max_order_bps_of_real_reserve: 100,
    max_orders_per_batch: 16,
    shorts: false,
    leverage: false,
  },
  latency_slots: 2,
  fees: {
    protocol_bps_fallback: 95,
    creator_bps_fallback: 30,
    base_fee_lamports: '5000',
    priority_fee_lamports: '100000',
    failed_tx_bps: 200,
  },
};

const CREATOR = 'CreatorDec1711111111111111111111111111111';
const MINT_A = 'MintADec171111111111111111111111111111111';
const MINT_B = 'MintBDec171111111111111111111111111111111';
const MINT_C = 'MintCDec171111111111111111111111111111111';

function createEvent(mint, slot) {
  return {
    event: 'CreateEvent', mint, creator: CREATOR, user: CREATOR, slot,
    virtual_quote_reserves: '30000000000',
    virtual_token_reserves: '1073000000000000',
    real_token_reserves: '793100000000000',
  };
}

function tradeEvent(mint, slot, realSol, user, isBuy = true, quoteSol = 1) {
  const rq = BigInt(Math.round(realSol * 1e9));
  return {
    event: 'TradeEvent', mint, creator: CREATOR, user, slot, is_buy: isBuy,
    quote_amount: String(BigInt(Math.round(quoteSol * 1e9))),
    virtual_quote_reserves: String(30000000000n + rq),
    virtual_token_reserves: '1000000000000000',
    real_quote_reserves: String(rq),
    real_token_reserves: '700000000000000',
  };
}

const batch = (seq, slot, events, account, fills = []) => ({
  type: 'batch', seq, slot, events, marks: [], fills,
  account: account ?? { cash_lamports: '10000000000', positions: [] },
});

// Slot 100: creator's coin A reaches 15 SOL real reserves (prior track record).
// Slot 200: same creator's coin B at 3 SOL -> creator entry, cap 0.03 SOL.
// Slot 300: coin C peaks at 20 SOL then the creator dumps 2 SOL of it ->
//   creator-dumping gate must skip it despite the creator record.
// Slot 400: B position reported with cost far below exit value -> take profit.
const lines = [
  hello,
  batch(0, 100, [createEvent(MINT_A, 100), tradeEvent(MINT_A, 100, 15, 'BuyerA11111111111111111111111111111111111')]),
  batch(1, 200, [createEvent(MINT_B, 200), tradeEvent(MINT_B, 200, 3, 'BuyerB11111111111111111111111111111111111')]),
  batch(2, 300, [
    createEvent(MINT_C, 300),
    tradeEvent(MINT_C, 300, 20, 'BuyerC11111111111111111111111111111111111'),
    tradeEvent(MINT_C, 300, 4, CREATOR, false, 2),
  ]),
  batch(3, 400, [tradeEvent(MINT_B, 400, 30, 'BuyerD11111111111111111111111111111111111')],
    { cash_lamports: '9900000000', positions: [{ mint: MINT_B, token_amount: '1000000000000', cost_lamports: '30000000' }] },
    [{ client_id: 'o1', mint: MINT_B, side: 'buy', status: 'filled', quote_lamports: '30000000' }]),
  { type: 'done', seq: 4, reason: 'end_of_data' },
];

const child = spawn('node', ['main.ts'], { cwd: new URL('.', import.meta.url).pathname });
let out = '';
let err = '';
child.stdout.on('data', (d) => { out += d; });
child.stderr.on('data', (d) => { err += d; });
child.stdin.end(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
const code = await new Promise((resolve, reject) => {
  child.on('close', resolve);
  child.on('error', reject);
});
assert.equal(code, 0, `bot exited ${code}: ${err}`);

const replies = out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
assert.equal(replies.length, 4, `expected 4 replies, got ${replies.length}`);
replies.forEach((r, i) => {
  assert.equal(r.type, 'reply');
  assert.equal(r.seq, i, 'reply seq echoes batch seq');
  assert.ok(Array.isArray(r.orders) && r.orders.length <= 16, 'orders within cap');
  for (const o of r.orders) {
    assert.ok(o.side === 'buy' || o.side === 'sell', 'valid side');
    assert.ok(!o.client_id.startsWith('_'), 'client_id not reserved');
    assert.ok(o.max_slippage_bps >= 0 && o.max_slippage_bps <= 10000, 'slippage in range');
    if (o.side === 'buy') assert.ok(BigInt(o.quote_lamports) > 0n, 'positive buy size');
    if (o.side === 'sell') assert.ok(BigInt(o.token_amount) > 0n, 'positive sell size');
  }
});

const buyB = replies[1].orders.find((o) => o.side === 'buy' && o.mint === MINT_B);
assert.ok(buyB, 'creator-repeat coin B should be bought');
assert.equal(buyB.quote_lamports, '30000000', 'stake capped at 1% of 3 SOL reserves');
assert.ok(
  !replies[2].orders.some((o) => o.mint === MINT_C),
  'creator-dumped coin C must be skipped',
);
const sellB = replies[3].orders.find((o) => o.side === 'sell' && o.mint === MINT_B);
assert.ok(sellB, 'take-profit exit should fire for coin B');
assert.equal(sellB.token_amount, '1000000000000', 'exit sells the whole stack');

console.log('test.mjs: all checks passed');
console.log('replies:', JSON.stringify(replies));
