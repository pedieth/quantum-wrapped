// Fetch layer for the quantum check. Public data only: mempool.space for Bitcoin, Blockscout for Ethereum.
import { getJSON, resolveAddress, normalizeName, CHAINS, RateLimited, nonceAt } from './api.js?v=11';
import { parseInput, classifyBtc, classifyEth, p2pkScript, KNOWN_PUBKEYS, siblingAddress } from './quantum.js?v=4';

export const MEMPOOL = 'https://mempool.space/api';
const ETH = CHAINS.eth.base;

export class BadInput extends Error {}

async function sha256Hex(hex) {
  const bytes = new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// esplora indexes outputs by sha256(scriptPubKey), which is how a raw pubkey (P2PK) is looked up
async function pubkeyStats(pubkey) {
  const h = await sha256Hex(p2pkScript(pubkey));
  return getJSON(`${MEMPOOL}/scripthash/${h}`, { source: 'mempool.space' });
}

async function addressStats(address) {
  try {
    return await getJSON(`${MEMPOOL}/address/${address}`, { source: 'mempool.space' });
  } catch (e) {
    // mempool.space answers 400 "Invalid Bitcoin address" for a bad checksum
    if (/error 400/.test(e.message)) throw new BadInput('That Bitcoin address doesn\'t check out. Double check it for typos.');
    throw e;
  }
}

export async function checkBtc({ address, type }) {
  if (type === 'p2pk') return classifyBtc({ address, type, stats: await pubkeyStats(address) });
  const known = KNOWN_PUBKEYS[address];
  // 1... and bc1q... addresses of the same key: spending from either one reveals it
  const sibling = await siblingAddress(address, type).catch(() => null);
  const [stats, extra, siblingStats] = await Promise.all([
    addressStats(address),
    known ? pubkeyStats(known) : null,
    // best effort: if the twin can't be read, the check still answers for the address itself
    sibling ? getJSON(`${MEMPOOL}/address/${sibling.address}`, { source: 'mempool.space', retries: 1 }).catch(() => null) : null,
  ]);
  return classifyBtc({ address, type, stats, pubkeyStats: extra, sibling, siblingStats });
}

// the account nonce is the number of txs it has sent; this is the source of truth for "has it signed anything"
const nonce = (address) => nonceAt('eth', address, 'latest', { retries: 2 });

// The same key signs on every EVM chain. An address that never sent on Ethereum may have sent on an L2,
// which exposes the key just the same. Only asked when the mainnet nonce is 0; a chain that fails is reported.
export const OTHER_EVM = ['base', 'arbitrum', 'optimism', 'polygon', 'robinhood'];
async function sentOnOtherChains(address) {
  const settled = await Promise.allSettled(OTHER_EVM.map((c) => nonceAt(c, address, 'latest', { retries: 0, timeout: 8000 })));
  const sentElsewhere = [];
  const unchecked = [];
  settled.forEach((r, i) => {
    const chain = CHAINS[OTHER_EVM[i]].name;
    if (r.status === 'fulfilled') { if (r.value > 0) sentElsewhere.push({ chain, count: r.value }); } else unchecked.push(chain);
  });
  return { sentElsewhere, unchecked };
}

export async function checkEth(address) {
  const info = await getJSON(`${ETH}/api/v2/addresses/${address}`);
  let sent = null;
  let sentAny = false;
  try {
    sent = await nonce(address);
  } catch {
    // fall back to the sent-tx list: one item is enough to know the key is out
    const d = await getJSON(`${ETH}/api/v2/addresses/${address}/transactions?filter=from`);
    sentAny = Boolean(d?.items?.length);
  }
  const isContract = Boolean(info?.is_contract) && info?.proxy_type !== 'eip7702';
  const elsewhere = !isContract && !sentAny && !(sent > 0) ? await sentOnOtherChains(address) : {};
  return classifyEth({ address, info, sent, sentAny, ...elsewhere });
}

/** What the page calls. Returns a result object from quantum.js, or throws BadInput / RateLimited / Error. */
export async function runCheck(input) {
  const p = parseInput(input);
  if (!p) throw new BadInput('Paste a Bitcoin address (1…, 3…, bc1…), an Ethereum 0x address, or an ENS name.');
  if (p.chain === 'btc') return checkBtc(p);
  if (p.chain === 'eth') return checkEth(p.address);
  const name = normalizeName(p.name);
  const address = name && await resolveAddress(name);
  if (!address) throw new BadInput('That doesn\'t look like an address or an ENS name we could resolve.');
  const r = await checkEth(address);
  return { ...r, name };
}

export function quantumError(e) {
  if (e instanceof BadInput) return e.message;
  if (e instanceof RateLimited) return 'The explorer is busy right now. Try again in a minute.';
  return `Couldn't load public chain data: ${e.message}. Give it a minute and try again.`;
}
