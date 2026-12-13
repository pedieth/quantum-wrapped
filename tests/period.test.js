// The "2026" / "Since day one" switch. Run: npm test
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parsePeriod, inPeriod, periodSince, periodPhrase, cardTitle, recapUrl, onchainAge, shortAge,
  computeRecap, shareText, persona,
} from '../docs/js/stats.js';
import { fetchWalletData, loadRecap, paginate } from '../docs/js/api.js';

const ME = '0x1111111111111111111111111111111111111111';
const UNI = '0x2222222222222222222222222222222222222222';
const BOB = '0x3333333333333333333333333333333333333333';
const NOW = Date.parse('2026-12-03T12:00:00Z');
const tx = (hash, ts, to = UNI, from = ME, fee = '1000000000000000') => ({
  hash, timestamp: ts, fee: { value: fee }, from: { hash: from }, to: { hash: to },
});
const SITE = 'https://wrapped.pedi.loc.cc/';

test('parsePeriod: only "all" means all time, everything else is the year', () => {
  assert.equal(parsePeriod('all'), 'all');
  assert.equal(parsePeriod(' ALL '), 'all');
  for (const v of [null, undefined, '', '2026', 'year', 'forever', 'al']) assert.equal(parsePeriod(v), 'year');
});

test('inPeriod / periodSince / periodPhrase', () => {
  assert.equal(inPeriod('2019-05-01T00:00:00Z', 'all'), true);
  assert.equal(inPeriod('2019-05-01T00:00:00Z', 'year'), false);
  assert.equal(inPeriod('2026-05-01T00:00:00Z', 'year'), true);
  assert.equal(inPeriod(null, 'all'), false);
  assert.equal(periodSince('year'), '2026-01-01');
  assert.equal(periodSince('all'), null);
  assert.equal(periodPhrase({ period: 'year', year: 2026 }), 'in 2026');
  assert.equal(periodPhrase({ period: 'all', year: 2026 }), 'since day one');
});

test('share links: default has no period param, all time adds ?period=all', () => {
  assert.equal(recapUrl(SITE, { address: 'vitalik.eth', chain: 'eth' }), `${SITE}?address=vitalik.eth&chain=eth`);
  assert.equal(recapUrl(SITE, { address: 'vitalik.eth', chain: 'eth', period: 'year' }), `${SITE}?address=vitalik.eth&chain=eth`);
  assert.equal(recapUrl(SITE, { address: 'vitalik.eth', chain: 'base', period: 'all' }), `${SITE}?address=vitalik.eth&chain=base&period=all`);
  // old params are replaced, not stacked
  assert.equal(recapUrl(`${SITE}?address=x&chain=eth&period=all`, { address: ME, chain: 'eth', period: 'year' }), `${SITE}?address=${ME}&chain=eth`);
  // an old link keeps working: no period means the year
  assert.equal(parsePeriod(new URL(`${SITE}?address=${ME}&chain=eth`).searchParams.get('period')), 'year');
});

test('onchainAge counts calendar years and months', () => {
  assert.equal(onchainAge('2023-08-03T10:00:00Z', NOW).label, '3 years, 4 months');
  assert.equal(onchainAge('2023-08-04T10:00:00Z', NOW).label, '3 years, 3 months'); // a day short of the 4th month
  assert.equal(onchainAge('2025-12-03T00:00:00Z', NOW).label, '1 year');
  assert.equal(onchainAge('2026-11-03T00:00:00Z', NOW).label, '1 month');
  assert.equal(onchainAge('2026-11-20T00:00:00Z', NOW).label, '13 days');
  assert.equal(onchainAge('2026-12-02T12:00:00Z', NOW).label, '1 day');
  assert.equal(onchainAge('2026-12-03T11:00:00Z', NOW).label, 'less than a day');
  assert.equal(onchainAge('2015-07-30T15:26:28Z', NOW).label, '11 years, 4 months');
  assert.equal(onchainAge('garbage', NOW), null);
  assert.equal(onchainAge('2027-01-01T00:00:00Z', NOW), null); // clock skew never gives a negative age
  assert.equal(shortAge(onchainAge('2023-08-03T10:00:00Z', NOW)), '3y 4m');
  assert.equal(shortAge(onchainAge('2025-12-03T00:00:00Z', NOW)), '1y');
  assert.equal(shortAge(onchainAge('2026-11-20T00:00:00Z', NOW)), '13d');
  assert.equal(shortAge(onchainAge('2026-12-03T11:00:00Z', NOW)), '<1d');
});

test('card title says which period', () => {
  assert.equal(cardTitle({ period: 'year', year: 2026 }, 'Ethereum'), 'QUANTUM WRAPPED 2026 · ETHEREUM');
  assert.equal(cardTitle({ year: 2026 }, 'Base'), 'QUANTUM WRAPPED 2026 · BASE');
  assert.equal(cardTitle({ period: 'all', year: 2026 }, 'Base'), 'QUANTUM WRAPPED · SINCE DAY ONE · BASE');
  assert.doesNotMatch(cardTitle({ period: 'all', year: 2026 }, 'Base'), /2026/);
});

const HISTORY = [
  tx('0xa', '2026-02-01T10:00:00Z'),
  tx('0xb', '2024-06-01T10:00:00Z', BOB),
  tx('0xc', '2021-03-02T10:00:00Z'),
  tx('0xd', '2021-03-02T11:00:00Z'),
  tx('0xe', '2021-03-20T11:00:00Z'),
  tx('0xf', '2026-03-20T11:00:00Z'),
];
const COUNTERS = { transactions_count: '1234', token_transfers_count: '5678', gas_usage_count: '999', validations_count: '0' };
const FIRST = { timestamp: '2020-01-15T08:00:00Z', hash: '0xfirst' };

test('all time: the whole history, busiest month carries its year, exact counters', () => {
  const r = computeRecap({
    address: ME, sentTxs: HISTORY, sentComplete: true, allTxs: HISTORY.slice(0, 3), allComplete: false,
    period: 'all', counters: COUNTERS, firstEver: FIRST, now: NOW,
  });
  assert.equal(r.period, 'all');
  assert.equal(r.sentCount, 6);
  assert.equal(r.gasEth, '0.006');
  assert.deepEqual(r.busiestMonth, { month: 3, year: 2021, name: 'March 2021', count: 3 });
  assert.deepEqual(r.busiestDay, { date: '2021-03-02', count: 2 });
  assert.equal(r.totalCount, 1234);
  assert.equal(r.totalComplete, true);
  assert.equal(r.tokenTransfersCount, 5678);
  assert.equal(r.firstTx, FIRST.timestamp);
  assert.equal(r.firstTxHash, '0xfirst');
  assert.equal(r.age.label, '6 years, 10 months');
  assert.equal(r.coveredFrom, null);

  const text = shareText(r, 'Ethereum', SITE);
  assert.match(text, /^My Quantum Wrapped since day one on Ethereum:/);
  assert.match(text, /On-chain since 2020-01-15 \(6 years, 10 months\)/);
  assert.match(text, /1234 transactions/);
  assert.doesNotMatch(text, /2026/);
});

test('year mode is untouched by the all-time inputs', () => {
  const base = { address: ME, sentTxs: HISTORY, sentComplete: true, allTxs: HISTORY, allComplete: true };
  const plain = computeRecap(base);
  const withExtras = computeRecap({ ...base, counters: COUNTERS, firstEver: FIRST, now: NOW });
  assert.deepEqual(withExtras, plain);
  assert.equal(plain.period, 'year');
  assert.equal(plain.sentCount, 2);
  assert.equal(plain.totalCount, 2);
  assert.deepEqual(plain.busiestMonth, { month: 2, name: 'February', count: 1 });
  assert.equal(plain.firstTx, '2026-02-01T10:00:00Z');
  assert.equal(plain.age, null);
  assert.equal(plain.tokenTransfersCount, null);
  assert.match(shareText(plain, 'Ethereum', SITE), /^My 2026 Quantum Wrapped on Ethereum:/);
});

test('all time, capped walk: "+" and ">" stay, first tx still exact from the explorer', () => {
  const recent = HISTORY.slice(0, 2);
  const r = computeRecap({ address: ME, sentTxs: recent, sentComplete: false, period: 'all', counters: COUNTERS, firstEver: FIRST, now: NOW });
  assert.equal(r.sentComplete, false);
  assert.equal(r.coveredFrom, '2024-06-01');
  assert.equal(r.totalCount, 1234); // the counter is exact even when the walk is not
  assert.equal(r.totalComplete, true);
  assert.equal(r.firstTx, FIRST.timestamp);
  const text = shareText(r, 'Ethereum', SITE);
  assert.match(text, />0\.002 ETH/);
  assert.match(text, /\(stats since 2024-06-01\)/);
});

test('all time without the cheap numbers: falls back honestly', () => {
  // counters failed, walk capped: count from the walk with a "+", no first tx guessed
  const capped = computeRecap({ address: ME, sentTxs: HISTORY.slice(0, 2), sentComplete: false, period: 'all', now: NOW, partial: true });
  assert.equal(capped.totalCount, 2);
  assert.equal(capped.totalComplete, false);
  assert.equal(capped.firstTx, null);
  assert.equal(capped.age, null);
  // whole sent list loaded but the oldest-first lookup failed: an incoming tx may be older, so no guess
  const sentOnly = computeRecap({ address: ME, sentTxs: HISTORY, sentComplete: true, period: 'all', now: NOW });
  assert.equal(sentOnly.firstTx, null);
  // the walk of every tx reached the first one: its oldest tx, incoming included, is exact
  const IN = tx('0xin', '2020-12-01T00:00:00Z', ME, BOB);
  const full = computeRecap({ address: ME, sentTxs: HISTORY, sentComplete: true, allTxs: [...HISTORY, IN], allComplete: true, period: 'all', now: NOW });
  assert.equal(full.firstTx, '2020-12-01T00:00:00Z');
  assert.equal(full.firstTxHash, '0xin');
  // a counter below what we already saw is wrong; never show fewer than we counted
  const low = computeRecap({ address: ME, sentTxs: HISTORY, sentComplete: true, period: 'all', counters: { transactions_count: '6' }, now: NOW });
  assert.equal(low.totalCount, 6);
  assert.equal(low.totalComplete, false);
  // junk counters are ignored
  const junk = computeRecap({ address: ME, sentTxs: HISTORY, sentComplete: true, period: 'all', counters: { transactions_count: 'n/a', token_transfers_count: '-1' }, now: NOW });
  assert.equal(junk.totalCount, 6);
  assert.equal(junk.tokenTransfersCount, null);
});

test('all time: first tx is the earlier of the explorer answer and a complete walk', () => {
  const r = computeRecap({ address: ME, sentTxs: HISTORY, sentComplete: true, allTxs: HISTORY, allComplete: true, period: 'all', firstEver: { timestamp: '2022-01-01T00:00:00Z', hash: '0xlate' }, now: NOW });
  assert.equal(r.firstTx, '2021-03-02T10:00:00Z');
  assert.equal(r.firstTxHash, '0xc');
});

test('empty wallet in all time is a Ghost, worded for all time', () => {
  const r = computeRecap({ address: ME, sentComplete: true, period: 'all', counters: { transactions_count: '0', token_transfers_count: '0' }, now: NOW });
  assert.equal(r.totalCount, 0);
  assert.equal(r.firstTx, null);
  assert.equal(r.persona.label, 'Ghost');
  assert.match(r.persona.blurb, /ever/);
  assert.doesNotMatch(r.persona.blurb, /year/);
  assert.match(persona({ sentCount: 0, partial: true, period: 'all' }).blurb, /history/);
  assert.match(persona({ sentCount: 0, partial: true }).blurb, /year/);
});

test('new copy has no em dashes (three legacy 2026 strings are kept byte for byte)', () => {
  const legacy = [
    "onward — older ${r.year} history",
    "was your month — ${fmt(",
    "a lost seed phrase — we won",
  ];
  for (const f of ['../docs/js/stats.js', '../docs/js/app.js', '../docs/js/card.js', '../docs/js/api.js', '../docs/index.html']) {
    let src = readFileSync(new URL(f, import.meta.url), 'utf8');
    for (const l of legacy) src = src.split(l).join('');
    assert.doesNotMatch(src, /\u2014/, f);
  }
  assert.doesNotMatch(persona({ sentCount: 3, gasWei: '0', period: 'all' }).blurb, /\u2014/);
});

// fetch path with a mocked explorer
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'retry-after': '0.001' },
});
const pages = (all, size = 2) => (u) => {
  const p = Number(u.searchParams.get('page') || 0);
  const items = all.slice(p * size, p * size + size);
  return json({ items, next_page_params: p * size + size < all.length ? { page: p + 1 } : null });
};

function mock(routes) {
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    calls.push(u);
    const path = u.pathname;
    if (path.endsWith('/counters')) return routes.counters(u);
    if (path.endsWith('/token-transfers')) return routes.transfers(u);
    if (u.searchParams.get('order') === 'asc') return routes.oldest(u);
    return u.searchParams.get('filter') === 'from' ? routes.sent(u) : routes.all(u);
  };
  return calls;
}
const newestFirst = [...HISTORY].sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));

test('paginate: since=null walks past Jan 1, the default stops there', async () => {
  mock({ sent: pages(newestFirst) });
  const year = await paginate(`https://x.test/api/v2/addresses/${ME}/transactions?filter=from`, { delay: 0 });
  assert.equal(year.items.length, 4); // page 2 crosses Jan 1, so it stops there
  const all = await paginate(`https://x.test/api/v2/addresses/${ME}/transactions?filter=from`, { since: null, delay: 0 });
  assert.equal(all.items.length, 6);
  assert.equal(all.complete, true);
});

test('fetchWalletData all time: walks past Jan 1, asks for counters and the oldest tx once', async () => {
  const calls = mock({
    sent: pages(newestFirst, 50),
    all: pages(newestFirst, 50),
    transfers: () => json({ items: [], next_page_params: null }),
    counters: () => json(COUNTERS),
    oldest: () => json({ items: [{ hash: '0xfirst', timestamp: FIRST.timestamp }], next_page_params: { x: 1 } }),
  });
  const r = await loadRecap(ME, 'eth', { period: 'all' });
  assert.equal(r.period, 'all');
  assert.equal(r.sentCount, 6);
  // the walk reached the first tx, so its exact count wins over the explorer counter
  assert.equal(r.totalCount, 6);
  assert.equal(r.totalComplete, true);
  assert.equal(r.firstTx, FIRST.timestamp);
  assert.equal(r.partial, false);
  const oldest = calls.find((u) => u.searchParams.get('order') === 'asc');
  assert.equal(oldest.searchParams.get('sort'), 'block_number');
  assert.equal(calls.filter((u) => u.pathname.endsWith('/counters')).length, 1);
});

test('fetchWalletData year: same requests as before, no counters', async () => {
  const calls = mock({
    sent: pages(newestFirst, 50),
    all: pages(newestFirst, 50),
    transfers: () => json({ items: [], next_page_params: null }),
    counters: () => { throw new Error('year mode should not ask for counters'); },
    oldest: () => { throw new Error('year mode should not ask for the oldest tx'); },
  });
  // audit-fixes: Ethereum now tries the one-request txlist first (see fetch.test.js); a chain
  // without it still makes exactly the same three walks as before
  const r = await loadRecap(ME, 'base');
  assert.equal(r.period, 'year');
  assert.equal(r.sentCount, 2);
  assert.deepEqual(calls.map((u) => u.pathname.split('/').pop() + u.search).sort(),
    ['token-transfers?filter=from', 'transactions', 'transactions?filter=from']);
});

test('all time: counter fills in only past the walk cap', async () => {
  mock({
    sent: pages(newestFirst, 2),
    all: pages(newestFirst, 2),
    transfers: () => json({ items: [], next_page_params: null }),
    counters: () => json(COUNTERS),
    oldest: () => json({ items: [{ hash: '0xfirst', timestamp: FIRST.timestamp }] }),
  });
  const r = await loadRecap(ME, 'eth', { period: 'all', maxPages: 2 });
  assert.equal(r.sentComplete, false);
  assert.equal(r.totalCount, 1234);
  assert.equal(r.totalComplete, true);
  assert.equal(r.coveredFrom, '2021-03-20');
});

test('all time: counter of 0 (explorer has not counted yet) is ignored', async () => {
  mock({
    sent: pages(newestFirst, 2),
    all: pages(newestFirst, 2),
    transfers: () => json({ items: [], next_page_params: null }),
    counters: () => json({ transactions_count: '0', token_transfers_count: '0', gas_usage_count: '0' }),
    oldest: () => json({ items: [{ hash: '0xfirst', timestamp: FIRST.timestamp }] }),
  });
  const r = await loadRecap(ME, 'eth', { period: 'all', maxPages: 2 });
  assert.equal(r.totalCount, 4);
  assert.equal(r.totalComplete, false);
  assert.equal(r.tokenTransfersCount, null);
  assert.match(shareText(r, 'Ethereum', SITE), /4\+ transactions/);
});

test('all time: counters rate-limited, recap still shows and is flagged partial', async () => {
  mock({
    all: pages(newestFirst, 50),
    sent: pages(newestFirst, 50),
    transfers: () => json({ items: [], next_page_params: null }),
    counters: () => json({}, 429),
    oldest: () => json({}, 429),
  });
  const data = await fetchWalletData(ME, 'eth', { period: 'all' });
  assert.equal(data.partial, true);
  assert.equal(data.rateLimited, true);
  assert.ok(data.failed.includes('counters'));
  const r = await loadRecap(ME, 'eth', { period: 'all' });
  assert.equal(r.partial, true);
  assert.equal(r.totalCount, 6);
  assert.equal(r.totalComplete, true); // the walk itself reached the first tx
  assert.equal(r.firstTx, '2021-03-02T10:00:00Z'); // the complete walk's oldest tx stands in
});

test('all time: explorer error on the oldest-tx lookup only', async () => {
  mock({
    all: pages(newestFirst, 50),
    sent: pages(newestFirst, 50),
    transfers: () => json({ items: [], next_page_params: null }),
    counters: () => json(COUNTERS),
    oldest: () => json({}, 503),
  });
  const r = await loadRecap(ME, 'eth', { period: 'all' });
  assert.equal(r.totalCount, 6);
  assert.equal(r.firstTx, '2021-03-02T10:00:00Z');
  assert.equal(r.partial, true);
});
