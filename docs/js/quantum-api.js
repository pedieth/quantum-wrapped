// Fetch layer for the quantum check. Public data only: mempool.space for Bitcoin, Blockscout for Ethereum.
import { getJSON, resolveAddress, normalizeName, CHAINS, RateLimited } from './api.js?v=10';
import { parseInput, classifyBtc, classifyEth, p2pkScript, KNOWN_PUBKEYS } from './quantum.js?v=3';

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
  const stats = await addressStats(address);
  const known = KNOWN_PUBKEYS[address];
  const extra = known ? await pubkeyStats(known) : null;
  return classifyBtc({ address, type, stats, pubkeyStats: extra });
}

// the account nonce is the number of txs it has sent; this is the source of truth for "has it signed anything"
async function nonce(address) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionCount', params: [address, 'latest'] });
  const d = await getJSON(`${ETH}/api/eth-rpc`, { retries: 2, init: { method: 'POST', body, headers: { 'content-type': 'application/json' } } });
  if (typeof d?.result !== 'string') throw new Error('no nonce');
  return Number(BigInt(d.result));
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
  return classifyEth({ address, info, sent, sentAny });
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
