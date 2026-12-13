// Pure functions that turn Blockscout API items into recap stats.
// No DOM, no fetch, so they run the same in the browser and under `node --test`.

export const YEAR = 2026;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

export function isAddress(s) {
  return /^0x[0-9a-fA-F]{40}$/.test(String(s || '').trim());
}

export function shortAddr(a) {
  return a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '';
}

const lc = (s) => String(s || '').toLowerCase();

// "2026-03-14T09:26:59.000000Z" -> "2026-03-14" (UTC)
export function utcDay(ts) {
  return String(ts || '').slice(0, 10);
}

export function inYear(ts, year = YEAR) {
  return utcDay(ts).startsWith(`${year}-`);
}

// Two recap periods: the calendar year (default) and the wallet's whole history.
// URLs carry ?period=all; anything else, including no param at all, is the year.
export const PERIODS = ['year', 'all'];
export function parsePeriod(v) {
  return String(v ?? '').trim().toLowerCase() === 'all' ? 'all' : 'year';
}

export function inPeriod(ts, period = 'year', year = YEAR) {
  return period === 'all' ? !!ts : inYear(ts, year);
}

/** Oldest day a list walk needs to reach, or null for "keep going to the very first tx". */
export function periodSince(period = 'year', year = YEAR) {
  return period === 'all' ? null : `${year}-01-01`;
}

/**
 * The period as unix seconds: start (Jan 1 00:00 UTC of the year, null for all time) and end
 * (Jan 1 of the next year once that is in the past, else null meaning "up to now").
 * The end matters from January on: without it next year's txs would be counted and fill the page caps.
 */
export function periodBounds(period = 'year', year = YEAR, now = Date.now()) {
  if (parsePeriod(period) === 'all') return { start: null, end: null };
  const start = Date.UTC(year, 0, 1) / 1000;
  const endMs = Date.UTC(year + 1, 0, 1);
  return { start, end: now >= endMs ? endMs / 1000 : null };
}

/**
 * One row of the explorer's Etherscan-style txlist -> the Blockscout v2 item fields the recap reads.
 * Fee is gasUsed * gasPrice, which is the whole fee on Ethereum (failed txs still pay).
 * `to.bare` marks an address with no label or contract flag yet.
 */
export function fromTxList(row = {}) {
  const ts = Number(row.timeStamp);
  return {
    hash: row.hash,
    timestamp: Number.isFinite(ts) ? new Date(ts * 1000).toISOString() : null,
    nonce: Number(row.nonce),
    from: { hash: row.from },
    to: row.to ? { hash: row.to, bare: true } : null,
    fee: { value: (BigInt(row.gasUsed || 0) * BigInt(row.gasPrice || 0)).toString() },
    status: row.isError === '1' ? 'error' : 'ok',
  };
}

/** "in 2026" / "since day one", for copy. */
export function periodPhrase(r) {
  return r.period === 'all' ? 'since day one' : `in ${r.year}`;
}

/** Share card header, upper case like the rest of the card. */
export function cardTitle(r, chainName = '') {
  const head = r.period === 'all' ? 'QUANTUM WRAPPED · SINCE DAY ONE' : `QUANTUM WRAPPED ${r.year}`;
  return chainName ? `${head} · ${chainName.toUpperCase()}` : head;
}

/** Shareable link. The year is the default, so only the all-time period adds a param and old links stay valid. */
export function recapUrl(base, { address, chain, period } = {}) {
  const u = new URL(base);
  u.search = '';
  if (address) u.searchParams.set('address', address);
  if (chain) u.searchParams.set('chain', chain);
  if (parsePeriod(period) === 'all') u.searchParams.set('period', 'all');
  return u.toString();
}

// Blockscout timestamps are ISO 8601 UTC. Returns ms, or NaN.
export function parseTime(ts) {
  return Date.parse(String(ts || ''));
}

/**
 * How long since the first transaction, in calendar terms (UTC).
 * { years, months, days, label } where label reads "3 years, 4 months".
 */
export function onchainAge(firstTs, now = Date.now()) {
  const a = new Date(parseTime(firstTs));
  const b = new Date(typeof now === 'number' ? now : parseTime(now));
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime()) || b < a) return null;
  let months = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
  if (b.getUTCDate() < a.getUTCDate()) months -= 1;
  const years = Math.floor(months / 12);
  months %= 12;
  const days = Math.floor((b - a) / 86400000);
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  let label;
  if (years || months) label = [years && plural(years, 'year'), months && plural(months, 'month')].filter(Boolean).join(', ');
  else label = days ? plural(days, 'day') : 'less than a day';
  return { years, months, days, label };
}

/** Compact age for the share card: "10y 4m", "4m", "12d". */
export function shortAge(age) {
  if (!age) return '';
  if (age.years || age.months) return [age.years && `${age.years}y`, age.months && `${age.months}m`].filter(Boolean).join(' ');
  return age.days ? `${age.days}d` : '<1d';
}

// a counter of 0, or below what the walk already found, is a counter that has not caught up
function plausible(n, seen) {
  return n !== null && n > 0 && n >= seen ? n : null;
}

// Blockscout counters come back as strings; keep only real non-negative integers.
function countOf(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function monthName(m) {
  return MONTHS[m - 1] || '';
}

// Best human label Blockscout gives us for an address object.
export function addressLabel(a) {
  if (!a) return null;
  if (a.name) return a.name;
  const tags = a.metadata?.tags || [];
  const named = tags.find((t) => t.tagType === 'name') || tags.find((t) => t.tagType === 'protocol');
  if (named?.name) return named.name;
  if (a.ens_domain_name) return a.ens_domain_name;
  if (a.public_tags?.[0]?.display_name) return a.public_tags[0].display_name;
  if (a.public_tags?.[0]?.label) return a.public_tags[0].label;
  return null;
}

// wei (string|bigint) -> ETH string with up to `dp` decimals
export function formatEth(wei, dp = 4) {
  const w = BigInt(wei || 0);
  const whole = w / 10n ** 18n;
  const frac = (w % 10n ** 18n).toString().padStart(18, '0').slice(0, dp).replace(/0+$/, '');
  if (whole === 0n && !frac && w > 0n) return `<0.${'0'.repeat(dp - 1)}1`;
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function topN(map, n) {
  return [...map.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, n);
}

/**
 * Build the recap.
 * @param {object} input
 * @param {string} input.address
 * @param {object[]} input.sentTxs     transactions with from == address (Blockscout v2 items)
 * @param {object[]} input.allTxs      all transactions (in + out), may be partial
 * @param {boolean} input.allComplete  true if allTxs reached Jan 1 (exact count)
 * @param {boolean} input.sentComplete true if sentTxs reached Jan 1
 * @param {object[]} input.transfers   token transfers sent from the wallet
 * @param {boolean} input.partial      true if a list failed or was rate-limited part way
 */
export function computeRecap({ address, sentTxs = [], allTxs = [], allComplete = false,
  sentComplete = false, transfers = [], partial = false, year = YEAR, symbol = 'ETH', guzzler = 0.25,
  period = 'year', counters = null, firstEver = null, sentTotal = null, now = Date.now() }) {
  period = parsePeriod(period);
  const all = period === 'all';
  const inP = (ts) => inPeriod(ts, period, year);
  const me = lc(address);
  const sent = sentTxs.filter((t) => inP(t.timestamp) && lc(t.from?.hash) === me);
  // sent txs are a subset of all txs; union by hash so a capped "all" list never undercounts
  const allHashes = new Set();
  for (const t of [...allTxs, ...sent]) if (inP(t.timestamp)) allHashes.add(lc(t.hash));
  // All time: a walk that reached the first tx is an exact count. Past the walk's cap, Blockscout's
  // counter fills in, but only when it is above what we already saw: the counter can lag, and it reads
  // 0 for wallets the explorer has not counted yet.
  const walkedAll = allComplete && sentComplete;
  const txCounter = all && !walkedAll ? countOf(counters?.transactions_count) : null;
  const useCounter = txCounter !== null && txCounter > allHashes.size;

  // gas: only fees the wallet itself paid
  let gasWei = 0n;
  for (const t of sent) gasWei += BigInt(t.fee?.value || 0);

  const byDay = new Map();
  const byMonth = new Map();
  const counterparties = new Map();
  const labels = new Map();
  for (const t of sent) {
    const d = utcDay(t.timestamp);
    byDay.set(d, (byDay.get(d) || 0) + 1);
    // a year only has one March; all time needs the year in the key ("2021-03")
    const m = all ? d.slice(0, 7) : Number(d.slice(5, 7));
    byMonth.set(m, (byMonth.get(m) || 0) + 1);
    const to = t.to?.hash;
    if (to && lc(to) !== me) {
      const k = lc(to);
      counterparties.set(k, (counterparties.get(k) || 0) + 1);
      if (!labels.has(k)) labels.set(k, t.to.bare ? { hash: to, label: null, bare: true } : { hash: to, label: addressLabel(t.to), isContract: !!t.to?.is_contract });
    }
  }

  // Spam contracts emit fake Transfer events "from" big wallets inside someone else's tx.
  // A real transfer sits in a tx the wallet sent, so match on tx hash wherever the sent list covers it.
  const sentHashes = new Set(sentTxs.filter((t) => lc(t.from?.hash) === me).map((t) => lc(t.hash)));
  const oldestSent = sentTxs.map((t) => t.timestamp).filter(Boolean).sort()[0];
  const covered = (ts) => sentComplete || (oldestSent && ts >= oldestSent);
  const tokens = new Map();
  const tokenMeta = new Map();
  for (const tr of transfers) {
    if (!inP(tr.timestamp) || !tr.token) continue;
    if (isSpamToken(tr.token)) continue;
    if (tr.transaction_hash && covered(tr.timestamp) && !sentHashes.has(lc(tr.transaction_hash))) continue;
    const addr = lc(tr.token.address_hash || tr.token.address);
    const symbol = tr.token.symbol || tr.token.name || shortAddr(addr);
    // same symbol from different contracts (bridged copies) counts as one token
    const k = lc(symbol);
    tokens.set(k, (tokens.get(k) || 0) + 1);
    if (!tokenMeta.has(k)) tokenMeta.set(k, { address: addr, symbol, name: tr.token.name || null });
  }

  // year: first tx the wallet sent this year. All time: the wallet's very first tx, in or out,
  // straight from the explorer (oldest first). If that lookup failed, the oldest tx of a walk that
  // reached the very first tx stands in; a capped walk never guesses.
  let firstTx = sent.length && sentComplete
    ? sent.map((t) => t.timestamp).sort()[0]
    : null;
  let firstTxHash = null;
  if (all) {
    firstTx = null;
    const walked = allComplete
      ? [...allTxs, ...sent].filter((t) => t.timestamp).sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1))[0]
      : null;
    // take the earlier of the two, so a lagging explorer answer can't skip a tx we saw ourselves
    const best = [firstEver, walked].filter((t) => t?.timestamp).sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1))[0];
    if (best) { firstTx = best.timestamp; firstTxHash = best.hash || null; }
  }

  // A capped sent list undercounts: past the cap, the nonce delta for the period is the exact count.
  // Only trusted when the walk was capped and the nonce count is at least what the walk saw.
  const nonceSent = sentComplete ? null : countOf(sentTotal);
  const exactSent = nonceSent !== null && nonceSent >= sent.length ? nonceSent : null;
  const sentCount = exactSent ?? sent.length;
  const walkedTotal = useCounter ? txCounter : allHashes.size;

  const [busiestDay] = topN(byDay, 1);
  const [busiestMonth] = topN(byMonth, 1);
  const [topCp] = topN(counterparties, 1);

  const recap = {
    year,
    period,
    address,
    sentCount,
    // the count is exact (walk complete, or nonce delta); sentComplete still says whether gas etc. cover every tx
    sentCountComplete: sentComplete || exactSent !== null,
    sentComplete,
    // every sent tx is also a tx that touched the wallet
    totalCount: Math.max(walkedTotal, sentCount),
    totalComplete: useCounter || (allComplete && sentComplete),
    // when we stopped paginating before Jan 1, stats only cover this day onward
    coveredFrom: sentComplete || !sent.length ? null : utcDay(sent.map((t) => t.timestamp).sort()[0]),
    gasWei: gasWei.toString(),
    gasEth: formatEth(gasWei),
    activeDays: byDay.size,
    busiestDay: busiestDay ? { date: busiestDay[0], count: busiestDay[1] } : null,
    busiestMonth: busiestMonth ? monthStat(busiestMonth) : null,
    topTokens: topN(tokens, 3).map(([k, count]) => ({ ...tokenMeta.get(k), count })),
    distinctTokens: tokens.size,
    topCounterparty: topCp ? { ...labels.get(topCp[0]), count: topCp[1] } : null,
    distinctCounterparties: counterparties.size,
    firstTx,
    firstTxHash,
    // all time only: how long the wallet has been around, and the explorer's exact token transfer count
    age: all && firstTx ? onchainAge(firstTx, now) : null,
    tokenTransfersCount: all ? plausible(countOf(counters?.token_transfers_count), transfers.length) : null,
    partial: !!partial,
    symbol,
    guzzler,
  };
  recap.persona = persona(recap);
  return recap;
}

function monthStat([key, count]) {
  if (typeof key === 'string') {
    const m = Number(key.slice(5, 7));
    return { month: m, year: Number(key.slice(0, 4)), name: `${monthName(m)} ${key.slice(0, 4)}`, count };
  }
  return { month: key, name: monthName(key), count };
}

/**
 * Deterministic persona from the recap. First matching rule wins.
 */
// Spam airdrops fake Transfer events "from" big wallets. Drop the obvious ones.
const SPAM = /(https?:|www\.|\.(com|io|net|org|xyz|website|site|app|top|gift|live|pro|vip|me|fi)\b|t\.me|claim|airdrop|reward|visit|voucher|bonus|\p{Extended_Pictographic})/iu;
export const MIN_HOLDERS = 50;
export function isSpamToken(token = {}) {
  if (token.reputation && token.reputation !== 'ok') return true;
  // Blockscout marks most spam "ok", but fake copies of real tokens have almost no holders
  const holders = token.holders_count ?? token.holders;
  if (holders !== null && holders !== undefined && holders !== '' && Number(holders) < MIN_HOLDERS) return true;
  return SPAM.test(`${token.symbol || ''} ${token.name || ''}`);
}

export function persona(r) {
  const gas = Number(formatEth(r.gasWei || 0, 6).replace('<', ''));
  const sent = r.sentCount || 0;
  // an empty result caused by a failed request says nothing about the wallet
  const all = r.period === 'all';
  if (sent === 0 && r.partial) return { label: 'Unknown', blurb: `The explorer only gave us part of your ${all ? 'history' : 'year'}, so no verdict this time.` };
  if (sent === 0 && !(r.distinctTokens > 0)) return { label: 'Ghost', blurb: `Not a single outgoing tx ${all ? 'ever' : 'this year'}. Silent, patient, unbothered.` };
  if (sent === 0) return { label: 'Quiet Mover', blurb: 'No transactions of your own, yet tokens still left the wallet. Apps did the clicking.' };
  if (sent >= 500 || (sent >= 200 && r.distinctTokens >= 15)) return { label: 'Degen', blurb: 'You clicked "confirm" more than most people blink.' };
  if (gas >= (r.guzzler ?? 0.25)) return { label: 'Gas Guzzler', blurb: 'Validators thank you for your service.' };
  if (r.distinctCounterparties >= 25) return { label: 'Explorer', blurb: 'New contract, who dis? You got around.' };
  // the 2026 blurb is kept byte for byte; all-time copy has no em dash
  if (sent <= 10) return { label: 'Diamond Hands', blurb: all ? 'Barely moved. Conviction or a lost seed phrase, we won\'t ask.' : 'Barely moved. Conviction or a lost seed phrase — we won\'t ask.' };
  if (r.distinctTokens >= 8) return { label: 'Token Collector', blurb: 'A little bit of everything in that bag.' };
  return { label: 'Steady Stacker', blurb: 'Consistent, deliberate, on-chain when it counts.' };
}

// Text for the X intent. Only includes stats that exist.
export function shareText(r, chainName, url) {
  const lines = [r.period === 'all'
    ? `My Quantum Wrapped since day one on ${chainName}:`
    : `My ${r.year} Quantum Wrapped on ${chainName}:`];
  if (r.period === 'all' && r.firstTx) lines.push(`• On-chain since ${utcDay(r.firstTx)}${r.age ? ` (${r.age.label})` : ''}`);
  if (r.totalCount) lines.push(`• ${r.totalCount}${r.totalComplete ? '' : '+'} transactions`);
  if (r.sentCount) lines.push(`• ${r.sentComplete ? '' : '>'}${r.gasEth} ${r.symbol || 'ETH'} spent on gas`);
  if (r.busiestMonth) lines.push(`• Busiest month: ${r.busiestMonth.name}`);
  if (r.topTokens?.length) lines.push(`• Top token: ${r.topTokens[0].symbol}`);
  lines.push(`Persona: ${r.persona.label}`);
  if (r.coveredFrom) lines.push(`(stats since ${r.coveredFrom})`);
  if (r.partial) lines.push('(partial data)');
  lines.push('', url);
  return lines.join('\n');
}
