// Behaviour of the real fetch + recap path with a mocked explorer. Run: npm test
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fetchWalletData, loadRecap, errorMessage, RateLimited } from '../docs/js/api.js';
import { computeRecap, shareText } from '../docs/js/stats.js';

const ME = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const ROUTER = '0x2222222222222222222222222222222222222222';
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'retry-after': '0.001' },
});
const tx = (n, day) => ({
  hash: `0x${String(n).padStart(64, '0')}`, timestamp: `2026-${day}T12:00:00.000000Z`,
  fee: { value: '1000000000000000' }, from: { hash: ME }, to: { hash: ROUTER, is_contract: true },
});
const transfer = (hash, day, token) => ({ transaction_hash: hash, timestamp: `2026-${day}T12:00:00.000000Z`, token });
const SENT = Array.from({ length: 12 }, (_, i) => tx(i + 1, `${String(i + 1).padStart(2, '0')}-10`));

// which list a url asks for
function kind(url) {
  const u = new URL(url);
  if (u.pathname.endsWith('/token-transfers')) return 'transfers';
  return u.searchParams.get('filter') === 'from' ? 'sent' : 'all';
}

// routes: { sent, all, transfers } -> (url) => Response
function mock(routes) {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return routes[kind(url)](new URL(url));
  };
  return calls;
}
const page = (items) => () => json({ items, next_page_params: null });

test('every request rate-limited: error, never a Ghost recap', async () => {
  mock({ sent: () => json({}, 429), all: () => json({}, 429), transfers: () => json({}, 429) });
  await assert.rejects(fetchWalletData(ME, 'eth'), RateLimited);
  let recap;
  const err = await loadRecap(ME, 'eth').then((r) => { recap = r; }, (e) => e);
  assert.equal(recap, undefined);
  assert.ok(err instanceof RateLimited);
  assert.match(errorMessage(err), /busy.*try again in a minute/i);
});

test('rate-limited part way: recap shown and flagged partial', async () => {
  mock({
    sent: (u) => (u.searchParams.get('page')
      ? json({}, 429)
      : json({ items: SENT.slice(0, 6), next_page_params: { page: 2 } })),
    all: page(SENT),
    transfers: () => json({}, 429),
  });
  const data = await fetchWalletData(ME, 'eth');
  assert.equal(data.rateLimited, true);
  assert.equal(data.partial, true);
  assert.deepEqual(data.failed, ['transfers']);
  const r = computeRecap({ address: ME, ...data });
  assert.equal(r.partial, true);
  assert.equal(r.sentCount, 6);
  assert.equal(r.sentComplete, false);
  assert.notEqual(r.persona.label, 'Ghost');
  assert.match(shareText(r, 'Ethereum', 'u'), /partial data/);
});

test('no sent txs plus a failed list is not called a Ghost', async () => {
  mock({ sent: page([]), all: page([]), transfers: () => json({}, 429) });
  const r = await loadRecap(ME, 'eth');
  assert.equal(r.partial, true);
  assert.notEqual(r.persona.label, 'Ghost');
});

const USDC = { address_hash: '0xa0b8', symbol: 'USDC', name: 'USD Coin', holders_count: '2500000', reputation: 'ok' };
const USDC_BRIDGED = { address_hash: '0xff97', symbol: 'USDC', name: 'USD Coin (bridged)', holders_count: '900000', reputation: 'ok' };
const WETH = { address_hash: '0x82af', symbol: 'WETH', name: 'Wrapped Ether', holders_count: '1200000', reputation: 'ok' };
const FAKE_USDT = { address_hash: '0xc82e', symbol: 'USDT', name: 'Tether USD', holders_count: '0', reputation: 'ok' };
const VPEPE1 = { address_hash: '0xc5ac', symbol: 'VPEPE', name: 'VitalikPEPE', holders_count: '0', reputation: 'ok' };
const VPEPE2 = { address_hash: '0xcc46', symbol: 'VPEPE', name: 'VitalikPEPE', holders_count: '0', reputation: 'ok' };
const BIGM = { address_hash: '0xf9b9', symbol: 'BIGM', name: 'BigBull Metaverse', holders_count: '6648', reputation: 'ok' };

const REAL = [
  transfer(SENT[0].hash, '01-10', USDC),
  transfer(SENT[1].hash, '02-10', USDC),
  transfer(SENT[2].hash, '03-10', WETH),
];
const SPAM = [
  transfer(`0x${'e'.repeat(64)}`, '02-24', FAKE_USDT),
  transfer(`0x${'b'.repeat(63)}1`, '11-24', VPEPE1),
  transfer(`0x${'b'.repeat(63)}2`, '11-25', VPEPE2),
  transfer(`0x${'b'.repeat(63)}3`, '08-16', BIGM), // plenty of holders, but not in a tx the wallet sent
  transfer(SENT[4].hash, '05-10', FAKE_USDT), // in our own tx, still a 0-holder fake
];

test('spam transfers never reach top tokens or the persona', async () => {
  mock({ sent: page(SENT), all: page(SENT), transfers: page([...SPAM, ...REAL]) });
  const r = await loadRecap(ME, 'arbitrum');
  assert.deepEqual(r.topTokens.map((t) => t.symbol), ['USDC', 'WETH']);
  assert.equal(r.distinctTokens, 2);
  const clean = computeRecap({ address: ME, sentTxs: SENT, allTxs: SENT, sentComplete: true, allComplete: true, transfers: REAL, guzzler: 0.01 });
  assert.deepEqual(r.persona, clean.persona);
  assert.equal(r.partial, false);
});

test('a wallet that sent nothing stays a Ghost despite airdropped spam', async () => {
  mock({ sent: page([]), all: page(SENT.map((t) => ({ ...t, from: { hash: ROUTER } }))), transfers: page(SPAM) });
  const r = await loadRecap(ME, 'polygon');
  assert.deepEqual(r.topTokens, []);
  assert.equal(r.persona.label, 'Ghost');
});

test('same symbol from two contracts is one token', () => {
  const r = computeRecap({
    address: ME, sentTxs: SENT, sentComplete: true,
    transfers: [...REAL, transfer(SENT[5].hash, '06-10', USDC_BRIDGED)],
  });
  assert.deepEqual(r.topTokens.map((t) => [t.symbol, t.count]), [['USDC', 3], ['WETH', 1]]);
  assert.equal(r.distinctTokens, 2);
});

test('transfers older than the loaded sent txs fall back to the holder and name checks', () => {
  const recent = SENT.slice(6); // sent list stopped in July
  const r = computeRecap({
    address: ME, sentTxs: recent, sentComplete: false,
    transfers: [transfer(`0x${'c'.repeat(64)}`, '01-05', WETH), transfer(`0x${'d'.repeat(64)}`, '01-06', FAKE_USDT)],
  });
  assert.deepEqual(r.topTokens.map((t) => t.symbol), ['WETH']);
});

test('one endpoint down (503): recap still renders from the others', async () => {
  const calls = mock({ sent: page(SENT), all: page(SENT), transfers: () => json({ error: 'down' }, 503) });
  const data = await fetchWalletData(ME, 'eth');
  assert.deepEqual(data.failed, ['transfers']);
  assert.equal(data.partial, true);
  assert.equal(data.rateLimited, false);
  const r = computeRecap({ address: ME, ...data });
  assert.equal(r.sentCount, 12);
  assert.equal(r.totalCount, 12);
  assert.equal(r.partial, true);
  assert.ok(calls.some((u) => kind(u) === 'transfers'));
});

test('sent list down: a clear error instead of an empty recap', async () => {
  mock({ sent: () => json({}, 503), all: page(SENT), transfers: page(REAL) });
  await assert.rejects(loadRecap(ME, 'eth'), /Blockscout error 503/);
});
