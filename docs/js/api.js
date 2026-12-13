// Tiny Blockscout v2 client. Uses global fetch (browser or Node 18+).
import { YEAR, isAddress, computeRecap, parsePeriod, periodSince, periodBounds, fromTxList, addressLabel } from './stats.js?v=9';

export const CHAINS = {
  // txlist: the explorer's Etherscan-style tx list is trusted for this chain (one request instead of up to 60 pages).
  // Only on chains where gasUsed * gasPrice is the whole fee; OP-stack chains add an L1 fee it does not include.
  eth: { name: 'Ethereum', symbol: 'ETH', guzzler: 0.25, base: 'https://eth.blockscout.com', explorer: 'https://eth.blockscout.com', txlist: true,
    // last block before Jan 1 00:00 UTC (getblocknobytime, closest=before). Saves a call from the small /api budget.
    yearStart: { 2026: 24136052 } },
  base: { name: 'Base', symbol: 'ETH', guzzler: 0.01, base: 'https://base.blockscout.com', explorer: 'https://base.blockscout.com' },
  arbitrum: { name: 'Arbitrum', symbol: 'ETH', guzzler: 0.01, base: 'https://arbitrum.blockscout.com', explorer: 'https://arbitrum.blockscout.com' },
  optimism: { name: 'Optimism', symbol: 'ETH', guzzler: 0.01, base: 'https://explorer.optimism.io', explorer: 'https://explorer.optimism.io' },
  polygon: { name: 'Polygon', symbol: 'POL', guzzler: 50, base: 'https://polygon.blockscout.com', explorer: 'https://polygon.blockscout.com' },
  robinhood: { name: 'Robinhood Chain', symbol: 'ETH', guzzler: 0.01, base: 'https://robinhoodchain.blockscout.com', explorer: 'https://robinhoodchain.blockscout.com' },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class RateLimited extends Error {}

// fetch with a deadline; a dropped connection is retried like a 5xx instead of killing the whole recap
async function fetchT(url, ms = 15000, opts = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ac.signal }); } finally { clearTimeout(t); }
}

// GET (or POST with `init`) JSON with retries: 429 and 5xx back off, a dropped connection retries.
// `source` only changes the wording of errors, so the quantum page can reuse this for mempool.space.
export async function getJSON(url, { retries = 4, init = {}, source = 'Blockscout', timeout = 15000 } = {}) {
  for (let i = 0; ; i++) {
    let res;
    try {
      res = await fetchT(url, timeout, { ...init, headers: { accept: 'application/json', ...(init.headers || {}) } });
    } catch (e) {
      if (i >= retries) throw new Error(`${source === 'Blockscout' ? 'the explorer' : source} did not answer (network error)`);
      await sleep(Math.min(1500 * 2 ** i, 15000));
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      // Blockscout's Etherscan-style /api and /api/eth-rpc allow ~10 calls per IP per half hour; when the
      // window is that far off, retrying only burns time, so give up now and let the caller fall back
      const far = res.status === 429 && Number(res.headers.get('x-ratelimit-reset')) > 60000;
      if (i >= retries || far) {
        if (res.status === 429) {
          const e = new RateLimited(`${source} rate limit hit`);
          e.resetMs = Number(res.headers.get('x-ratelimit-reset')) || 0;
          throw e;
        }
        throw new Error(`${source} error ${res.status}`);
      }
      const wait = retryWait(res.headers, i);
      await sleep(wait);
      continue;
    }
    if (res.status === 404) return null;
    if (res.status === 403) throw new Error(`${source === 'Blockscout' ? 'the explorer' : source} refused the request (403, likely a Cloudflare bot check)`);
    if (!res.ok) throw new Error(`${source} error ${res.status}`);
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('json')) throw new Error(`${source} returned a non-JSON response (possibly a bot check)`);
    return res.json();
  }
}

/**
 * How long to wait before retrying a 429/5xx. Retry-After is in seconds; Blockscout instead sends
 * x-ratelimit-reset in milliseconds until its window resets. Falls back to exponential backoff.
 */
export function retryWait(headers, attempt = 0) {
  const ra = Number(headers?.get?.('retry-after'));
  if (ra > 0) return Math.min(ra * 1000, 15000);
  const reset = Number(headers?.get?.('x-ratelimit-reset'));
  if (reset > 0 && reset <= 60000) return Math.min(reset + 100, 15000);
  return Math.min(1500 * 2 ** attempt, 15000);
}

/** Clean what people paste: "@Nick.ETH ", "nick" -> "nick.eth". Any dotted ENS name is allowed (.base.eth, .xyz, subnames). */
export function normalizeName(input) {
  let q = String(input || '').trim().replace(/^@/, '').replace(/\s+/g, '').replace(/[\u3002\uff0e\uff61]/g, '.').toLowerCase();
  if (!q || isAddress(q)) return q;
  if (!q.includes('.')) q += '.eth';
  return /^[^./]+(\.[^./]+)+$/.test(q) ? q : '';
}

async function viaResolver(url, pick) {
  const res = await fetchT(url, 8000, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(String(res.status));
  const a = pick(await res.json());
  if (!isAddress(a)) throw new Error('no address');
  return a;
}

async function isContract(a) {
  try {
    const d = await getJSON(`${CHAINS.eth.base}/api/v2/addresses/${a}`, { retries: 1 });
    return d?.is_contract !== false;
  } catch { return true; } // unsure: safer to say "no wallet" than show someone else's year
}

export async function resolveAddress(input, chain = 'eth') {
  const raw = String(input || '').trim();
  if (isAddress(raw)) return raw;
  const name = normalizeName(raw);
  if (!name) return null;

  // ENS lives on mainnet; resolve there regardless of the selected chain.
  // Two independent resolvers race; the first real address wins (covers offchain names like *.base.eth).
  try {
    return await Promise.any([
      viaResolver(`https://api.ensideas.com/ens/resolve/${encodeURIComponent(name)}`, (d) => d && d.address),
      viaResolver(`https://api.ensdata.net/${encodeURIComponent(name)}`, (d) => d && d.address),
    ]);
  } catch { /* fall through to Blockscout */ }

  // Blockscout's name service (BENS). Names with no address record set still have an owner wallet:
  // use the wrapped owner, then the owner, so "name not found" only happens for names that really don't exist.
  try {
    const d = await getJSON(`https://bens.services.blockscout.com/api/v1/1/domains/${encodeURIComponent(name)}`, { retries: 1 });
    if (isAddress(d?.resolved_address?.hash)) return d.resolved_address.hash;
    // an owner that is a contract (a custody or "graveyard" contract, a vault) is not the person; never show its stats
    for (const a of [d?.wrapped_owner?.hash, d?.owner?.hash]) {
      if (isAddress(a) && !(await isContract(a))) return a;
    }
    return null;
  } catch { /* fall through */ }

  // Fallback: Blockscout search.
  const data = await getJSON(`${CHAINS.eth.base}/api/v2/search?q=${encodeURIComponent(name)}`);
  const hit = (data?.items || []).find((it) => it.type === 'ens_domain' && it.ens_info?.name?.toLowerCase() === name);
  const h = hit?.address_hash || hit?.address;
  return isAddress(h) && !(await isContract(h)) ? h : null;
}

/**
 * Walk a paginated list endpoint newest -> oldest until items are older than `since`
 * (Jan 1 of `year` by default; null walks to the very first item) or `maxPages` is reached.
 * Returns { items, complete }.
 */
export async function paginate(url, { year = YEAR, since = `${year}-01-01`, maxPages = 20, delay = 150, onPage } = {}) {
  const items = [];
  let params = null;
  for (let page = 0; page < maxPages; page++) {
    const u = new URL(url);
    if (params) for (const [k, v] of Object.entries(params)) if (v !== null) u.searchParams.set(k, v);
    let data;
    try {
      data = await getJSON(u.toString());
    } catch (e) {
      // keep what we already have; with nothing loaded an empty list would look like an empty wallet
      if (items.length) return { items, complete: false, interrupted: true, rateLimited: e instanceof RateLimited };
      throw e;
    }
    const batch = data?.items || [];
    items.push(...batch);
    onPage?.(page + 1);
    const oldest = batch[batch.length - 1]?.timestamp;
    if (!data?.next_page_params || !batch.length) return { items, complete: true };
    if (since && oldest && oldest < since) return { items, complete: true };
    params = data.next_page_params;
    await sleep(delay);
  }
  return { items, complete: false };
}

/**
 * The cheap all-time numbers: Blockscout's exact counters, and the wallet's oldest tx
 * (the transactions list sorted oldest first, one page). Either may fail; the recap then
 * falls back to what the walk found and says so.
 */
export async function fetchAllTime(address, chain = 'eth') {
  const base = `${CHAINS[chain].base}/api/v2/addresses/${address}`;
  const [c, f] = await Promise.allSettled([
    getJSON(`${base}/counters`),
    getJSON(`${base}/transactions?sort=block_number&order=asc`),
  ]);
  const counters = c.status === 'fulfilled' && c.value ? c.value : null;
  const oldest = f.status === 'fulfilled' ? (f.value?.items || [])[0] : null;
  const firstEver = oldest?.timestamp ? { timestamp: oldest.timestamp, hash: oldest.hash || null } : null;
  const errors = [c, f].filter((r) => r.status === 'rejected').map((r) => r.reason);
  return { counters, firstEver, failed: errors.length > 0, rateLimited: errors.some((e) => e instanceof RateLimited) };
}

// ---- Etherscan-compatible endpoints that every Blockscout instance also serves ----
// They share a small per-IP budget (about 10 calls per half hour, separate from the v2 API). Once it is
// spent, remember until when, so later recaps in this tab go straight to the page walk.
const apiPausedUntil = {};
export function apiPaused(chain, now = Date.now()) { return (apiPausedUntil[chain] || 0) > now; }
async function etherscanApi(chain, fn) {
  if (apiPaused(chain)) throw new RateLimited('explorer /api budget spent');
  try { return await fn(); } catch (e) {
    if (e instanceof RateLimited && e.resetMs > 60000) apiPausedUntil[chain] = Date.now() + e.resetMs;
    throw e;
  }
}
export function resetApiBudget() { for (const k of Object.keys(apiPausedUntil)) delete apiPausedUntil[k]; }

/** Last block at or before a unix time (seconds). Jan 1 of a known year comes from the table, no request. */
export async function blockAt(chain, unixSec) {
  const d0 = new Date(unixSec * 1000);
  if (d0.getUTCMonth() === 0 && d0.getUTCDate() === 1 && unixSec % 86400 === 0) {
    const known = CHAINS[chain].yearStart?.[d0.getUTCFullYear()];
    if (Number.isSafeInteger(known)) return known;
  }
  const d = await etherscanApi(chain, () => getJSON(`${CHAINS[chain].base}/api?module=block&action=getblocknobytime&timestamp=${unixSec}&closest=before`, { retries: 0, timeout: 10000 }));
  const n = Number(d?.result?.blockNumber);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('no block number');
  return n;
}

/** Account nonce (txs it has sent, plus any EIP-7702 authorizations it signed) at a block tag. */
export async function nonceAt(chain, address, tag = 'latest', { retries = 2, timeout = 15000 } = {}) {
  const t = typeof tag === 'number' ? `0x${tag.toString(16)}` : tag;
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionCount', params: [address, t] });
  const d = await etherscanApi(chain, () => getJSON(`${CHAINS[chain].base}/api/eth-rpc`, { retries, timeout, init: { method: 'POST', body, headers: { 'content-type': 'application/json' } } }));
  if (typeof d?.result !== 'string' || !/^0x[0-9a-f]+$/i.test(d.result)) throw new Error('no nonce');
  return Number(BigInt(d.result));
}

export const TXLIST_MAX = 10000;

/**
 * The period's transactions (in and out) in one request, newest first, mapped to the v2 item shape.
 * Returns { items, complete } or throws, and the caller falls back to walking the v2 lists.
 * complete is false when the explorer's 10,000 row page was full.
 */
export async function fetchTxList(address, chain = 'eth', period = 'year', { now = Date.now(), year = YEAR } = {}) {
  const { start, end } = periodBounds(period, year, now);
  // the block at or before Jan 1 may itself be from Dec 31; computeRecap drops anything outside the period
  const [from, to] = await Promise.all([start ? blockAt(chain, start) : 0, end ? blockAt(chain, end) : null]);
  const u = new URL(`${CHAINS[chain].base}/api`);
  for (const [k, v] of Object.entries({ module: 'account', action: 'txlist', address, startblock: from, sort: 'desc', page: 1, offset: TXLIST_MAX })) u.searchParams.set(k, v);
  if (to !== null) u.searchParams.set('endblock', to);
  // no retries: on any trouble the caller falls back to the page walk, which has its own backoff
  const d = await etherscanApi(chain, () => getJSON(u.toString(), { retries: 0, timeout: 30000 }));
  if (d?.status === '0' && /no transactions/i.test(d?.message || '')) return { items: [], complete: true };
  if (!Array.isArray(d?.result)) throw new Error('txlist unavailable');
  return { items: d.result.map(fromTxList), complete: d.result.length < TXLIST_MAX };
}

/**
 * Exact number of txs the address sent in the period, from its nonce at the period's edges.
 * Two to four tiny requests; used only when the sent list was capped. null when unavailable.
 */
export async function fetchSentTotal(address, chain = 'eth', period = 'year', { now = Date.now(), year = YEAR } = {}) {
  try {
    const { start, end } = periodBounds(period, year, now);
    const [a, b] = await Promise.all([
      start ? blockAt(chain, start).then((n) => nonceAt(chain, address, n, { retries: 1 })) : 0,
      end ? blockAt(chain, end).then((n) => nonceAt(chain, address, n, { retries: 1 })) : nonceAt(chain, address, 'latest', { retries: 1 }),
    ]);
    return b >= a ? b - a : null;
  } catch { return null; }
}

/** Fetch everything the recap needs. onProgress(fraction, label). period: 'year' (default) or 'all'. */
export async function fetchWalletData(address, chain = 'eth', { onProgress, maxPages = 40, period = 'year', now = Date.now() } = {}) {
  period = parsePeriod(period);
  const all = period === 'all';
  const since = periodSince(period);
  const base = `${CHAINS[chain].base}/api/v2/addresses/${address}`;
  // all time walks the same lists with the same caps; the explorer's counter only fills in past the cap,
  // because Blockscout's counters can lag or read 0 for wallets it has not counted yet
  const plan = [
    ['sent', `${base}/transactions?filter=from`, maxPages, 'Reading your transactions'],
    ['all', `${base}/transactions`, Math.ceil(maxPages / 2), 'Counting everything that touched you'],
    ['transfers', `${base}/token-transfers?filter=from`, Math.ceil(maxPages / 2), 'Checking your tokens'],
  ];
  const total = plan.reduce((s, p) => s + p[2], 0);
  const seen = {};
  const tick = (key, n, label) => { seen[key] = n; const d = Object.values(seen).reduce((a, b) => a + b, 0); onProgress?.(Math.min(1, d / total), label); };
  onProgress?.(0, plan[0][3]);
  // the three lists come from different endpoints, so they load side by side.
  // One failing list should not take the others down with it.
  const allTime = all ? fetchAllTime(address, chain) : null;
  const walk = ([key, url, pages, label]) =>
    paginate(url, { since, maxPages: pages, onPage: (n) => tick(key, n, label) }).finally(() => tick(key, pages, label));
  // Fast path: one Etherscan-style request returns the whole period's txs (in and out). The token list
  // is still walked alongside. If the fast path is unavailable, the sent and all lists are walked as before.
  const transfersP = walk(plan[2]);
  let fast = null;
  if (CHAINS[chain].txlist) {
    try { fast = await fetchTxList(address, chain, period, { now }); } catch { fast = null; }
  }
  const out = {};
  const failed = [];
  const settleInto = (keys, settled) => settled.forEach((r, i) => {
    const key = keys[i];
    if (r.status === 'fulfilled') out[key] = r.value;
    else { failed.push(key); out[key] = { items: [], complete: false, error: r.reason }; }
  });
  if (fast) {
    const me = address.toLowerCase();
    out.sent = { items: fast.items.filter((t) => t.from?.hash?.toLowerCase() === me), complete: fast.complete };
    out.all = { items: fast.items, complete: fast.complete };
    tick('sent', plan[0][2], plan[0][3]); tick('all', plan[1][2], plan[1][3]);
    settleInto(['transfers'], await Promise.allSettled([transfersP]));
  } else {
    settleInto(['sent', 'all', 'transfers'], await Promise.allSettled([walk(plan[0]), walk(plan[1]), transfersP]));
  }
  // every stat and the persona come from the sent list; without it there is nothing honest to show
  if (out.sent.error) throw busy(out.sent.error);
  const extra = allTime ? await allTime : null;
  if (extra?.failed) failed.push('counters');
  // a capped sent list undercounts busy wallets; the nonce at the period's edges gives the exact count
  const sentTotal = out.sent.complete ? null : await fetchSentTotal(address, chain, period, { now });
  const lists = Object.values(out);
  return {
    sentTotal,
    period,
    sentTxs: out.sent.items,
    sentComplete: out.sent.complete,
    allTxs: out.all.items,
    allComplete: out.all.complete,
    transfers: out.transfers.items,
    counters: extra?.counters || null,
    firstEver: extra?.firstEver || null,
    rateLimited: lists.some((r) => r.rateLimited || r.error instanceof RateLimited) || !!extra?.rateLimited,
    failed,
    partial: failed.length > 0 || lists.some((r) => r.interrupted),
  };
}

function busy(e) {
  return e instanceof RateLimited ? new RateLimited('the explorer is busy, try again in a minute') : e;
}

/** Fetch and compute in one go: what the page shows. Throws instead of returning a recap built on nothing. */
export async function loadRecap(address, chain = 'eth', opts = {}) {
  const data = await fetchWalletData(address, chain, opts);
  const recap = computeRecap({ address, ...data, symbol: CHAINS[chain].symbol, guzzler: CHAINS[chain].guzzler, now: opts.now ?? Date.now() });
  await labelTopCounterparty(recap, chain);
  return recap;
}

// The fast path's rows carry bare addresses; look up the one address the recap names (label, contract or not).
export async function labelTopCounterparty(recap, chain) {
  const cp = recap.topCounterparty;
  if (!cp?.bare) return;
  const { bare, ...rest } = cp;
  try {
    const info = await getJSON(`${CHAINS[chain].base}/api/v2/addresses/${cp.hash}`, { retries: 1 });
    recap.topCounterparty = { ...rest, label: addressLabel(info), isContract: !!info?.is_contract };
  } catch {
    recap.topCounterparty = { ...rest, label: null, isContract: false };
  }
}

/**
 * Remember a recap promise per wallet/chain/period. A failed load is forgotten, and so is a partial one
 * (rate-limited or part of the explorer down), so switching back retries instead of showing the gaps forever.
 */
export function rememberRecap(cache, key, pending) {
  cache.set(key, pending);
  pending.then((r) => { if (r?.partial && cache.get(key) === pending) cache.delete(key); },
    () => { if (cache.get(key) === pending) cache.delete(key); });
  return pending;
}

export function errorMessage(e) {
  if (e instanceof RateLimited) return 'The explorer is busy right now. Try again in a minute.';
  return `Couldn't load data from Blockscout: ${e.message}. Give it a minute and try again.`;
}
