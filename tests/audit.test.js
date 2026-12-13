// Regression tests for the fixes on the audit-fixes branch (see AUDIT.md). Run: npm test
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { computeRecap, periodBounds, fromTxList } from '../docs/js/stats.js';
import { fetchWalletData, loadRecap, getJSON, retryWait, rememberRecap, RateLimited, CHAINS, apiPaused, resetApiBudget } from '../docs/js/api.js';
import { keyHash, siblingAddress, p2wpkhAddress, classifyBtc, classifyEth } from '../docs/js/quantum.js';
import { runCheck } from '../docs/js/quantum-api.js';

const ME = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const ROUTER = '0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D';
const OTHER = '0x1111111111111111111111111111111111111111';
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; resetApiBudget(); });
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'retry-after': '0.001', ...headers },
});

// route by what the app asks for; every call is recorded
function mock(routes) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    calls.push(u);
    const p = u.pathname;
    const body = init?.body ? JSON.parse(init.body) : null;
    if (p.endsWith('/api/eth-rpc')) return routes.rpc ? routes.rpc(u, body) : json({}, 404);
    if (p === '/api' && u.searchParams.get('module') === 'block') return routes.block ? routes.block(u) : json({}, 404);
    if (p === '/api' && u.searchParams.get('action') === 'txlist') return routes.txlist ? routes.txlist(u) : json({}, 404);
    if (p.endsWith('/token-transfers')) return (routes.transfers || (() => json({ items: [], next_page_params: null })))(u);
    if (p.endsWith('/counters')) return (routes.counters || (() => json({})))(u);
    if (/\/addresses\/0x[0-9a-fA-F]{40}$/.test(p)) return (routes.address || (() => json({}, 404)))(u);
    if (p.startsWith('/api/address/') || p.startsWith('/api/scripthash/')) return (routes.mempool || (() => json({}, 404)))(u);
    if (u.searchParams.get('filter') === 'from') return (routes.sent || (() => json({ items: [], next_page_params: null })))(u);
    return (routes.all || (() => json({ items: [], next_page_params: null })))(u);
  };
  return calls;
}

// ---------- periods and year boundaries ----------

test('periodBounds: the year starts Jan 1 00:00 UTC and only gets an end once it is over', () => {
  const mid = periodBounds('year', 2026, Date.parse('2026-12-13T07:00:00Z'));
  assert.equal(mid.start, Date.parse('2026-01-01T00:00:00Z') / 1000);
  assert.equal(mid.end, null);
  const after = periodBounds('year', 2026, Date.parse('2027-01-05T00:00:00Z'));
  assert.equal(after.end, Date.parse('2027-01-01T00:00:00Z') / 1000);
  assert.deepEqual(periodBounds('all', 2026), { start: null, end: null });
});

test('fromTxList maps an Etherscan-style row onto the v2 fields the recap reads', () => {
  const t = fromTxList({ hash: '0xabc', timeStamp: '1767225600', nonce: '7', from: ME, to: ROUTER, gasUsed: '21000', gasPrice: '1000000000', isError: '1' });
  assert.equal(t.timestamp, '2026-01-01T00:00:00.000Z');
  assert.equal(t.fee.value, String(21000n * 1000000000n)); // failed txs still pay
  assert.deepEqual(t.to, { hash: ROUTER, bare: true });
  assert.equal(t.status, 'error');
  assert.equal(fromTxList({ hash: '0xc', timeStamp: '1767225600', from: ME, to: '', gasUsed: '1', gasPrice: '1' }).to, null);
});

// ---------- exact sent count past the page cap ----------

const v2tx = (n, ts) => ({ hash: `0x${String(n).padStart(64, '0')}`, timestamp: ts, fee: { value: '1' }, from: { hash: ME }, to: { hash: ROUTER, is_contract: true } });

test('a capped sent walk uses the nonce delta for the count (vitalik.eth 2026: 4,348, not "2,000+")', () => {
  const sentTxs = Array.from({ length: 2000 }, (_, i) => v2tx(i, '2026-06-01T00:00:00Z'));
  const r = computeRecap({ address: ME, sentTxs, allTxs: [], sentComplete: false, allComplete: false, sentTotal: 4348 });
  assert.equal(r.sentCount, 4348);
  assert.equal(r.sentCountComplete, true);
  assert.equal(r.sentComplete, false); // gas etc. still only cover the walked txs
  assert.ok(r.totalCount >= r.sentCount, 'every sent tx touched the wallet');
  assert.equal(r.persona.label, 'Degen');
  // a nonce count below what the walk saw is not trusted
  assert.equal(computeRecap({ address: ME, sentTxs, sentComplete: false, sentTotal: 5 }).sentCount, 2000);
  // a complete walk is already exact
  assert.equal(computeRecap({ address: ME, sentTxs: sentTxs.slice(0, 3), sentComplete: true, sentTotal: 99 }).sentCount, 3);
});

test('capped walk on a chain without txlist: nonce at Jan 1 and now gives the exact count', async () => {
  const items = Array.from({ length: 50 }, (_, i) => v2tx(i, '2026-06-01T00:00:00Z'));
  mock({
    sent: () => json({ items, next_page_params: { page: 2 } }),
    all: () => json({ items, next_page_params: { page: 2 } }),
    block: () => json({ status: '1', result: { blockNumber: '1000' } }),
    rpc: (u, body) => json({ jsonrpc: '2.0', id: 1, result: body.params[1] === 'latest' ? '0x2710' : '0x64' }), // 10000 - 100
  });
  const r = await loadRecap(ME, 'base', { maxPages: 1 });
  assert.equal(r.sentComplete, false);
  assert.equal(r.sentCount, 9900);
  assert.equal(r.sentCountComplete, true);
});

// ---------- Ethereum fast path: one txlist request instead of up to 60 pages ----------

const row = (n, day, o = {}) => ({
  hash: `0x${String(n).padStart(64, 'a')}`, timeStamp: String(Date.parse(`2026-${day}T12:00:00Z`) / 1000), nonce: String(n),
  from: ME, to: ROUTER, gasUsed: '100000', gasPrice: '10000000000', isError: '0', ...o,
});

test('eth year: txlist replaces the sent/all walks, Jan 1 block comes from the table, top counterparty gets its label', async () => {
  const rows = [row(3, '11-02'), row(2, '05-01'), row(1, '01-03', { from: OTHER, to: ME })];
  const calls = mock({
    txlist: () => json({ status: '1', message: 'OK', result: rows }),
    address: () => json({ hash: ROUTER, name: 'UniswapV2Router02', is_contract: true }),
  });
  const r = await loadRecap(ME, 'eth', { now: Date.parse('2026-12-13T00:00:00Z') });
  const tl = calls.find((u) => u.searchParams.get('action') === 'txlist');
  assert.equal(tl.searchParams.get('startblock'), String(CHAINS.eth.yearStart[2026]));
  assert.equal(tl.searchParams.get('endblock'), null);
  assert.equal(calls.filter((u) => u.searchParams.get('module') === 'block').length, 0);
  assert.equal(calls.filter((u) => /\/transactions$/.test(u.pathname)).length, 0, 'no v2 tx walks');
  assert.equal(r.sentCount, 2);
  assert.equal(r.totalCount, 3);
  assert.equal(r.sentComplete, true);
  assert.equal(r.gasWei, String(2n * 100000n * 10000000000n));
  assert.equal(r.topCounterparty.label, 'UniswapV2Router02');
  assert.equal(r.topCounterparty.isContract, true);
  assert.equal('bare' in r.topCounterparty, false);
});

test('eth year after Dec 31: txlist gets an endblock so next year\'s txs do not count', async () => {
  const calls = mock({
    block: () => json({ status: '1', result: { blockNumber: '26770000' } }),
    txlist: () => json({ status: '1', message: 'OK', result: [row(1, '06-01'), { ...row(2, '06-01'), timeStamp: String(Date.parse('2027-01-02T00:00:00Z') / 1000) }] }),
  });
  const data = await fetchWalletData(ME, 'eth', { now: Date.parse('2027-01-05T00:00:00Z') });
  const tl = calls.find((u) => u.searchParams.get('action') === 'txlist');
  assert.equal(tl.searchParams.get('endblock'), '26770000');
  const r = computeRecap({ address: ME, ...data });
  assert.equal(r.sentCount, 1);
});

test('eth: "No transactions found" is an empty, complete year (Ghost), not an error', async () => {
  mock({ txlist: () => json({ status: '0', message: 'No transactions found', result: [] }) });
  const r = await loadRecap(ME, 'eth', { now: Date.parse('2026-12-13T00:00:00Z') });
  assert.equal(r.sentCount, 0);
  assert.equal(r.partial, false);
  assert.equal(r.persona.label, 'Ghost');
});

test('eth: txlist unavailable or rate-limited falls back to the page walk at once', async () => {
  for (const txlist of [() => json({ status: '0', message: 'NOTOK', result: 'Max rate limit reached' }), () => json({}, 429, { 'x-ratelimit-reset': '1390000' })]) {
    const calls = mock({ txlist, sent: () => json({ items: [v2tx(1, '2026-03-01T00:00:00Z')], next_page_params: null }) });
    const t0 = Date.now();
    const r = await loadRecap(ME, 'eth', { now: Date.parse('2026-12-13T00:00:00Z') });
    assert.equal(r.sentCount, 1);
    assert.equal(calls.filter((u) => u.searchParams.get('action') === 'txlist').length, 1, 'no retries on the small /api budget');
    assert.ok(Date.now() - t0 < 1000);
  }
});

test('eth: once the /api budget is spent, later recaps in the tab skip it instead of waiting on another 429', async () => {
  const far = () => json({}, 429, { 'x-ratelimit-reset': '1390000' });
  mock({ txlist: far });
  await loadRecap(ME, 'eth', { now: Date.parse('2026-12-13T00:00:00Z') });
  assert.equal(apiPaused('eth'), true);
  const calls = mock({ txlist: far });
  await loadRecap(ME, 'eth', { now: Date.parse('2026-12-13T00:00:00Z') });
  assert.equal(calls.filter((u) => u.pathname === '/api').length, 0);
  assert.equal(apiPaused('base'), false, 'each explorer has its own budget');
});

test('eth: a full txlist page (10,000 rows) is reported as capped, never as complete', async () => {
  const rows = Array.from({ length: 10000 }, (_, i) => row(10000 - i, '06-01'));
  mock({ txlist: () => json({ status: '1', message: 'OK', result: rows }), rpc: () => json({ jsonrpc: '2.0', id: 1, result: '0x0' }) });
  const data = await fetchWalletData(ME, 'eth', { now: Date.parse('2026-12-13T00:00:00Z') });
  assert.equal(data.sentComplete, false);
  assert.equal(data.allComplete, false);
});

// ---------- rate limits ----------

test('retryWait honours Retry-After, then Blockscout x-ratelimit-reset (ms), then backs off', () => {
  const h = (o) => new Headers(o);
  assert.equal(retryWait(h({ 'retry-after': '2' }), 0), 2000);
  assert.equal(retryWait(h({ 'x-ratelimit-reset': '2719' }), 0), 2819);
  assert.equal(retryWait(h({}), 2), 6000);
  assert.equal(retryWait(h({ 'x-ratelimit-reset': '1390000' }), 0), 1500); // far reset: not waited on
});

test('a 429 whose window resets in minutes fails at once instead of retrying 4 times', async () => {
  let n = 0;
  globalThis.fetch = async () => { n++; return new Response('{}', { status: 429, headers: { 'content-type': 'application/json', 'x-ratelimit-reset': '1391560' } }); };
  const t0 = Date.now();
  await assert.rejects(getJSON('https://eth.blockscout.com/api/eth-rpc'), RateLimited);
  assert.equal(n, 1);
  assert.ok(Date.now() - t0 < 500);
});

// ---------- recap cache ----------

test('rememberRecap keeps good recaps, forgets failed and partial ones so they are retried', async () => {
  const cache = new Map();
  const ok = Promise.resolve({ partial: false });
  rememberRecap(cache, 'a', ok); await ok; await null;
  assert.ok(cache.has('a'));
  const part = Promise.resolve({ partial: true });
  rememberRecap(cache, 'b', part); await part; await null;
  assert.equal(cache.has('b'), false);
  const bad = Promise.reject(new Error('x'));
  rememberRecap(cache, 'c', bad); await bad.catch(() => {}); await null;
  assert.equal(cache.has('c'), false);
});

// ---------- quantum: same key under 1... and bc1q... ----------

test('keyHash / siblingAddress: BIP173 vector, 1BgGZ9... <-> bc1qw508d6...', async () => {
  const p2pkh = '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH';
  const p2wpkh = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
  assert.equal(Buffer.from(keyHash(p2pkh, 'p2pkh')).toString('hex'), '751e76e8199196d454941c45d1b3a323f1433bd6');
  assert.equal(Buffer.from(keyHash(p2wpkh, 'p2wpkh')).toString('hex'), '751e76e8199196d454941c45d1b3a323f1433bd6');
  assert.deepEqual(await siblingAddress(p2pkh, 'p2pkh'), { type: 'p2wpkh', address: p2wpkh });
  assert.deepEqual(await siblingAddress(p2wpkh, 'p2wpkh'), { type: 'p2pkh', address: p2pkh });
  assert.equal(p2wpkhAddress(keyHash('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', 'p2pkh')), 'bc1qvt5s0v2uhuna2sjnn84ldu8m2r4m3rcc4048ry');
  assert.equal(keyHash('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5', 'p2wpkh'), null); // bad checksum
  assert.equal(await siblingAddress('34xp4vRoCGJym3xR7yCVPFHoCNxv4Twseo', 'p2sh'), null);
});

const st = ({ funded = 0, spent = 0, spentCount = 0, txs = 1 } = {}) => ({
  chain_stats: { funded_txo_count: txs, funded_txo_sum: funded, spent_txo_count: spentCount, spent_txo_sum: spent, tx_count: txs },
  mempool_stats: { funded_txo_count: 0, funded_txo_sum: 0, spent_txo_count: 0, spent_txo_sum: 0, tx_count: 0 },
});

test('classifyBtc: never spent here, but the twin address of the same key spent -> exposed', () => {
  const sibling = { type: 'p2wpkh', address: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' };
  const r = classifyBtc({ address: '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH', type: 'p2pkh', stats: st({ funded: 5000 }), sibling, siblingStats: st({ funded: 10, spent: 10, spentCount: 1 }) });
  assert.equal(r.exposed, true);
  assert.equal(r.risk, 'high');
  assert.match(r.reason, /same key/);
  // twin never spent: unchanged, low
  const low = classifyBtc({ address: '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH', type: 'p2pkh', stats: st({ funded: 5000 }), sibling, siblingStats: st({ funded: 7 }) });
  assert.equal(low.exposed, false);
  assert.equal(low.risk, 'low');
});

test('runCheck BTC asks mempool.space about the twin too; a failing twin lookup does not break the check', async () => {
  const seen = [];
  mock({ mempool: (u) => { seen.push(u.pathname); return u.pathname.includes('bc1q') ? json({}, 500) : json(st({ funded: 100 })); } });
  const r = await runCheck('1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH');
  assert.ok(seen.some((p) => p.endsWith('/bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4')));
  assert.equal(r.risk, 'low');
});

// ---------- quantum: same key on every EVM chain ----------

const einfo = (o = {}) => ({ hash: ME, coin_balance: '1000', is_contract: false, has_tokens: false, ...o });

test('classifyEth: never sent on Ethereum but sent on an L2 -> exposed; unknown chains are named', () => {
  const r = classifyEth({ address: ME, info: einfo(), sent: 0, sentElsewhere: [{ chain: 'Optimism', count: 5 }] });
  assert.equal(r.exposed, true);
  assert.equal(r.risk, 'high');
  assert.deepEqual(r.exposedOn, ['Optimism']);
  assert.match(r.notes.join(' '), /5 transactions on Optimism/);
  const low = classifyEth({ address: ME, info: einfo(), sent: 0, unchecked: ['Base'] });
  assert.equal(low.exposed, false);
  assert.match(low.notes.join(' '), /Couldn't check Base/);
});

test('classifyEth: one transaction reads "1 transaction", not "1 transactions"', () => {
  assert.match(classifyEth({ address: ME, info: einfo(), sent: 1 }).reason, /sent 1 transaction,/);
});

test('runCheck ETH: mainnet nonce 0 checks the other EVM chains; a contract does not', async () => {
  const calls = mock({
    address: () => json(einfo({ coin_balance: '0' })),
    rpc: (u) => json({ jsonrpc: '2.0', id: 1, result: u.hostname === 'explorer.optimism.io' ? '0x2' : '0x0' }),
  });
  const r = await runCheck(ME);
  assert.equal(r.exposed, true);
  assert.deepEqual(r.exposedOn, ['Optimism']);
  assert.equal(calls.filter((u) => u.pathname.endsWith('/api/eth-rpc')).length, 6);

  const c2 = mock({ address: () => json(einfo({ is_contract: true })), rpc: () => json({ jsonrpc: '2.0', id: 1, result: '0x1' }) });
  assert.equal((await runCheck(ME)).risk, 'depends');
  assert.equal(c2.filter((u) => u.pathname.endsWith('/api/eth-rpc') && u.hostname !== 'eth.blockscout.com').length, 0);
});

// ---------- static assets ----------

test('every ?v= reference to a file agrees, and every modulepreload matches the version actually imported', () => {
  const dir = new URL('../docs/', import.meta.url);
  const files = ['index.html', 'quantum.html', '404.html', ...readdirSync(new URL('js/', dir)).map((f) => `js/${f}`)];
  const versions = {};
  for (const f of files) {
    const src = readFileSync(new URL(f, dir), 'utf8');
    for (const m of src.matchAll(/(?:\.\/|js\/|css\/|\/css\/)?([\w-]+\.(?:js|css))\?v=(\d+)/g)) {
      (versions[m[1]] ||= new Set()).add(m[2]);
    }
  }
  for (const [file, set] of Object.entries(versions)) assert.equal(set.size, 1, `${file} is referenced as ?v=${[...set].join(' and ?v=')}`);
  for (const page of ['index.html', 'quantum.html']) {
    const src = readFileSync(new URL(page, dir), 'utf8');
    assert.match(src, /rel="modulepreload"/, page);
  }
});

test('Pages extras exist: cache headers for versioned assets and a real 404 page', () => {
  const h = readFileSync(new URL('../docs/_headers', import.meta.url), 'utf8');
  assert.match(h, /\/js\/\*\n\s+Cache-Control: public, max-age=\d+/);
  assert.ok(existsSync(new URL('../docs/404.html', import.meta.url)));
});
