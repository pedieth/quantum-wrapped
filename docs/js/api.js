// Tiny Blockscout v2 client. Uses global fetch (browser or Node 18+).
import { YEAR, isAddress, computeRecap, parsePeriod, periodSince } from './stats.js?v=8';

export const CHAINS = {
  eth: { name: 'Ethereum', symbol: 'ETH', guzzler: 0.25, base: 'https://eth.blockscout.com', explorer: 'https://eth.blockscout.com' },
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
export async function getJSON(url, { retries = 4, init = {}, source = 'Blockscout' } = {}) {
  for (let i = 0; ; i++) {
    let res;
    try {
      res = await fetchT(url, 15000, { ...init, headers: { accept: 'application/json', ...(init.headers || {}) } });
    } catch (e) {
      if (i >= retries) throw new Error(`${source === 'Blockscout' ? 'the explorer' : source} did not answer (network error)`);
      await sleep(Math.min(1500 * 2 ** i, 15000));
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      if (i >= retries) {
        if (res.status === 429) throw new RateLimited(`${source} rate limit hit`);
        throw new Error(`${source} error ${res.status}`);
      }
      const wait = Number(res.headers.get('retry-after')) * 1000 || 1500 * 2 ** i;
      await sleep(Math.min(wait, 15000));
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

/** Resolve an ENS name to an address, or validate a 0x address. */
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

/** Fetch everything the recap needs. onProgress(fraction, label). period: 'year' (default) or 'all'. */
export async function fetchWalletData(address, chain = 'eth', { onProgress, maxPages = 40, period = 'year' } = {}) {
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
  const settled = await Promise.allSettled(plan.map(([key, url, pages, label]) =>
    paginate(url, { since, maxPages: pages, onPage: (n) => tick(key, n, label) }).finally(() => tick(key, pages, label))));
  const out = {};
  const failed = [];
  settled.forEach((r, i) => {
    const key = plan[i][0];
    if (r.status === 'fulfilled') out[key] = r.value;
    else { failed.push(key); out[key] = { items: [], complete: false, error: r.reason }; }
  });
  // every stat and the persona come from the sent list; without it there is nothing honest to show
  if (out.sent.error) throw busy(out.sent.error);
  const extra = allTime ? await allTime : null;
  if (extra?.failed) failed.push('counters');
  const lists = Object.values(out);
  return {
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
  return computeRecap({ address, ...data, symbol: CHAINS[chain].symbol, guzzler: CHAINS[chain].guzzler });
}

export function errorMessage(e) {
  if (e instanceof RateLimited) return 'The explorer is busy right now. Try again in a minute.';
  return `Couldn't load data from Blockscout: ${e.message}. Give it a minute and try again.`;
}
