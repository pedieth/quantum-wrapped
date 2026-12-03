// Quantum check: address types, exposure and risk. Run: npm test
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  btcType, parseInput, classifyBtc, classifyEth, formatBtc, p2pkScript, isPubkey, KNOWN_PUBKEYS,
} from '../docs/js/quantum.js';
import { runCheck, quantumError, BadInput } from '../docs/js/quantum-api.js';

const GENESIS_PK = KNOWN_PUBKEYS['1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'];
const ADDR = {
  p2pkh: '1NDyJtNTjmwk5xPNhjgAMu4HDHigtobu1s',
  p2sh: '34xp4vRoCGJym3xR7yCVPFHoCNxv4Twseo',
  p2wpkh: 'bc1qu2kfu6xgucs85tsup6rm2u0nedr3lwmcqqg4c2',
  p2wsh: 'bc1qgdjqv0av3q56jvd82tkdjpy7gdp9ut8tlqmgrpmv24sq90ecnvqqjwvw97',
  p2tr: 'bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297',
};
// mempool.space shaped stats
const stats = ({ funded = 0, spent = 0, spentCount = 0, txs = 1, mFunded = 0, mSpent = 0, mSpentCount = 0 } = {}) => ({
  chain_stats: { funded_txo_count: txs, funded_txo_sum: funded, spent_txo_count: spentCount, spent_txo_sum: spent, tx_count: txs },
  mempool_stats: { funded_txo_count: 0, funded_txo_sum: mFunded, spent_txo_count: mSpentCount, spent_txo_sum: mSpent, tx_count: mFunded || mSpentCount ? 1 : 0 },
});
const EMPTY = stats({ txs: 0 });

test('address types from their shape', () => {
  for (const [type, a] of Object.entries(ADDR)) assert.equal(btcType(a), type, a);
  assert.equal(btcType(ADDR.p2wpkh.toUpperCase()), 'p2wpkh');
  assert.equal(btcType(GENESIS_PK), 'p2pk');
  assert.equal(btcType(`02${'a'.repeat(64)}`), 'p2pk');
  assert.equal(btcType('bc1qBadMixedCase0000000000000000000000000'), null);
  assert.equal(btcType('bc1qu2kfu6xgucs85tsup6rm2u0nedr3lwmcqqg4cb'), null); // "b" is not bech32
  assert.equal(btcType('0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'), null);
  assert.ok(isPubkey(GENESIS_PK));
});

test('parseInput routes BTC, ETH and ENS', () => {
  assert.deepEqual(parseInput(` ${ADDR.p2tr.toUpperCase()} `), { chain: 'btc', type: 'p2tr', address: ADDR.p2tr });
  assert.equal(parseInput('0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045').chain, 'eth');
  assert.deepEqual(parseInput('vitalik.eth'), { chain: 'ens', name: 'vitalik.eth' });
  assert.equal(parseInput('1inch').chain, 'ens');
  assert.equal(parseInput('bc1qnotreal'), null);
  assert.equal(parseInput('two words'), null);
  assert.equal(parseInput(''), null);
});

test('formatBtc and the P2PK script', () => {
  assert.equal(formatBtc(9148088), '0.09148088');
  assert.equal(formatBtc(100000000), '1');
  assert.equal(formatBtc(0), '0');
  assert.equal(p2pkScript(GENESIS_PK), `41${GENESIS_PK}ac`);
  assert.equal(p2pkScript(`02${'a'.repeat(64)}`), `2102${'a'.repeat(64)}ac`);
});

for (const type of ['p2pkh', 'p2sh', 'p2wpkh', 'p2wsh']) {
  test(`${type}: never spent is low, spent with funds is high, spent and empty is medium`, () => {
    const address = ADDR[type];
    const low = classifyBtc({ address, type, stats: stats({ funded: 5000 }) });
    assert.equal(low.risk, 'low');
    assert.equal(low.exposed, false);
    assert.equal(low.balance, '0.00005 BTC');

    const high = classifyBtc({ address, type, stats: stats({ funded: 5000, spent: 1000, spentCount: 1, txs: 2 }) });
    assert.equal(high.risk, 'high');
    assert.equal(high.exposed, true);
    assert.match(high.fix[0], /bc1q/);

    const empty = classifyBtc({ address, type, stats: stats({ funded: 5000, spent: 5000, spentCount: 1, txs: 2 }) });
    assert.equal(empty.risk, 'medium');
    assert.equal(empty.exposed, true);
    assert.match(empty.reason, /exposed but empty/i);
  });
}

test('a spend still in the mempool counts as exposed', () => {
  const r = classifyBtc({ address: ADDR.p2wpkh, type: 'p2wpkh', stats: stats({ funded: 5000, mSpent: 1000, mSpentCount: 1 }) });
  assert.equal(r.exposed, true);
  assert.equal(r.risk, 'high');
  assert.equal(r.balanceSats, 4000);
});

test('legacy never-spent carries the old P2PK caveat; script types mention scripts', () => {
  assert.match(classifyBtc({ address: ADDR.p2pkh, type: 'p2pkh', stats: stats({ funded: 1 }) }).notes[0], /pay-to-pubkey/);
  assert.equal(classifyBtc({ address: ADDR.p2wpkh, type: 'p2wpkh', stats: stats({ funded: 1 }) }).notes.length, 0);
  assert.match(classifyBtc({ address: ADDR.p2sh, type: 'p2sh', stats: stats({ funded: 2, spent: 1, spentCount: 1 }) }).reason, /script/);
});

test('taproot: exposed whenever it holds funds, by design', () => {
  const held = classifyBtc({ address: ADDR.p2tr, type: 'p2tr', stats: stats({ funded: 265092 }) });
  assert.equal(held.risk, 'high');
  assert.equal(held.exposed, true);
  assert.ok(held.fix.some((f) => /by design/.test(f)));
  const empty = classifyBtc({ address: ADDR.p2tr, type: 'p2tr', stats: stats({ funded: 10, spent: 10, spentCount: 1 }) });
  assert.equal(empty.risk, 'medium');
  const unused = classifyBtc({ address: ADDR.p2tr, type: 'p2tr', stats: EMPTY });
  assert.equal(unused.risk, 'low');
  assert.match(unused.reason, /carries the public key/);
});

test('p2pk: always exposed', () => {
  const r = classifyBtc({ address: GENESIS_PK, type: 'p2pk', stats: stats({ funded: 5000000000 }) });
  assert.equal(r.risk, 'high');
  assert.equal(r.exposed, true);
  assert.equal(classifyBtc({ address: GENESIS_PK, type: 'p2pk', stats: stats({ funded: 1, spent: 1, spentCount: 1 }) }).risk, 'medium');
});

test('genesis address: never spent, but its key is public, so high', () => {
  const r = classifyBtc({
    address: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', type: 'p2pkh',
    stats: stats({ funded: 5772264375, txs: 67623 }), pubkeyStats: stats({ funded: 5001036288, txs: 19 }),
  });
  assert.equal(r.exposed, true);
  assert.equal(r.risk, 'high');
  assert.equal(r.balanceSats, 5772264375 + 5001036288);
  assert.match(r.notes[0], /genesis/);
});

test('never used address is low', () => {
  const r = classifyBtc({ address: ADDR.p2wpkh, type: 'p2wpkh', stats: EMPTY });
  assert.equal(r.risk, 'low');
  assert.match(r.reason, /never been used/);
});

const VITALIK = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const info = (o = {}) => ({ hash: VITALIK, coin_balance: '0', is_contract: false, has_tokens: false, ...o });

test('eth: sent + balance is high, never sent is low', () => {
  const high = classifyEth({ address: VITALIK, info: info({ coin_balance: '5801590281237777884' }), sent: 5975 });
  assert.equal(high.risk, 'high');
  assert.equal(high.exposed, true);
  assert.equal(high.balance, '5.8015 ETH');
  assert.match(high.fix.join(' '), /protocol upgrade/);
  assert.match(high.fix.join(' '), /until you send/);

  const low = classifyEth({ address: VITALIK, info: info({ coin_balance: '1000' }), sent: 0 });
  assert.equal(low.risk, 'low');
  assert.equal(low.exposed, false);
});

test('eth: sent and empty is medium, tokens are called out', () => {
  assert.match(classifyEth({ address: VITALIK, info: info(), sent: 3 }).reason, /exposed but empty/i);
  const tok = classifyEth({ address: VITALIK, info: info({ has_tokens: true }), sent: 3 });
  assert.equal(tok.risk, 'medium');
  assert.match(tok.reason, /tokens/);
});

test('eth: nonce unknown falls back to the sent list', () => {
  assert.equal(classifyEth({ address: VITALIK, info: info({ coin_balance: '1' }), sent: null, sentAny: true }).risk, 'high');
  assert.equal(classifyEth({ address: VITALIK, info: null, sent: null }).risk, 'low');
});

test('eth: a contract has no key; an EIP-7702 account is still an EOA', () => {
  const safe = classifyEth({ address: VITALIK, info: info({ is_contract: true, coin_balance: '10' }), sent: 1 });
  assert.equal(safe.risk, 'depends');
  assert.equal(safe.exposed, null);
  assert.match(safe.fix[0], /owner|signer/);

  const d = classifyEth({ address: VITALIK, info: info({ is_contract: true, proxy_type: 'eip7702', coin_balance: '10' }), sent: 5 });
  assert.equal(d.type, 'eoa');
  assert.equal(d.risk, 'high');
  assert.match(d.notes[0], /7702/);
});

test('copy has no em dashes', () => {
  const src = readFileSync(new URL('../docs/js/quantum.js', import.meta.url), 'utf8')
    + readFileSync(new URL('../docs/js/quantum-api.js', import.meta.url), 'utf8')
    + readFileSync(new URL('../docs/quantum.html', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\u2014/);
});

// fetch path with a mocked network
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'retry-after': '0.001' },
});

test('runCheck: BTC uses mempool.space, genesis also checks its P2PK script', async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/scripthash/')) return json(stats({ funded: 50, txs: 1 }));
    return json(stats({ funded: 100 }));
  };
  const r = await runCheck('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa');
  assert.equal(r.risk, 'high');
  assert.equal(r.balanceSats, 150);
  // sha256 of the genesis P2PK script, as esplora indexes it
  assert.ok(calls.some((u) => u.endsWith('/scripthash/3318537dfb3135df9f3d950dbdf8a7ae68dd7c7dfef61ed17963ff80f3850474')));
});

test('runCheck: a bad BTC checksum is a clear input error', async () => {
  globalThis.fetch = async () => new Response('Invalid Bitcoin address', { status: 400 });
  await assert.rejects(runCheck(ADDR.p2wpkh), BadInput);
});

test('runCheck: ETH reads the nonce over eth-rpc, 429 backs off then succeeds', async () => {
  let hits = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/api/eth-rpc')) return json({ jsonrpc: '2.0', id: 1, result: '0x1757' });
    if (hits++ === 0) return json({}, 429);
    return json(info({ coin_balance: '1000000000000000000' }));
  };
  const r = await runCheck(VITALIK);
  assert.equal(r.risk, 'high');
  assert.equal(r.sentCount, 5975);
  assert.equal(hits, 2);
});

test('runCheck: nonsense input never hits the network', async () => {
  globalThis.fetch = async () => { throw new Error('should not fetch'); };
  await assert.rejects(runCheck('hello world'), BadInput);
  assert.match(quantumError(new BadInput('x')), /^x$/);
});
