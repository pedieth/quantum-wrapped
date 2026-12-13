// Pure logic for the quantum check: what kind of address this is, whether its public key
// is already on-chain, and what to do about it. No DOM, no fetch, so it runs under `node --test`.
//
// Background: a big enough quantum computer could, some day, work out a private key from a
// public key. Most addresses only show a hash of the key until you spend from them, so the
// question is simply "has this key been revealed yet, and is anything still sitting behind it".

import { isAddress, formatEth } from './stats.js?v=9';

const lc = (s) => String(s || '').toLowerCase();

// Pubkeys that are public knowledge but never show up under their 1... address in the explorer.
// The genesis block paid 50 BTC straight to this key (pay-to-pubkey), and people still send gifts to it.
export const KNOWN_PUBKEYS = {
  '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa':
    '04678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f61deb649f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5f',
};

export const BTC_TYPES = {
  p2pk: 'pay-to-pubkey (P2PK)',
  p2pkh: 'legacy (P2PKH, starts with 1)',
  p2sh: 'script hash (P2SH, starts with 3)',
  p2wpkh: 'native SegWit (P2WPKH, bc1q)',
  p2wsh: 'SegWit script (P2WSH, bc1q)',
  p2tr: 'Taproot (P2TR, bc1p)',
};

/** A raw public key in hex, the only way to point at a P2PK output. */
export function isPubkey(s) {
  return /^(0[23][0-9a-f]{64}|04[0-9a-f]{128})$/i.test(String(s || '').trim());
}

/** Bitcoin mainnet address type from its shape, or null. The explorer does the checksum. */
export function btcType(input) {
  const s = String(input || '').trim();
  if (isPubkey(s)) return 'p2pk';
  if (/^1[1-9A-HJ-NP-Za-km-z]{25,33}$/.test(s)) return 'p2pkh';
  if (/^3[1-9A-HJ-NP-Za-km-z]{25,33}$/.test(s)) return 'p2sh';
  const b = lc(s);
  if (s !== b && s !== s.toUpperCase()) return null; // bech32 is all lower or all upper
  if (/^bc1q[02-9ac-hj-np-z]{38}$/.test(b)) return 'p2wpkh';
  if (/^bc1q[02-9ac-hj-np-z]{58}$/.test(b)) return 'p2wsh';
  if (/^bc1p[02-9ac-hj-np-z]{58}$/.test(b)) return 'p2tr';
  return null;
}

/**
 * Work out what the user pasted.
 * -> { chain: 'btc', type, address } | { chain: 'eth', address } | { chain: 'ens', name } | null
 */
export function parseInput(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  if (isAddress(s)) return { chain: 'eth', address: s };
  const type = btcType(s);
  if (type) return { chain: 'btc', type, address: type.startsWith('p2w') || type === 'p2tr' ? lc(s) : s };
  // anything dotted, or a bare word, is treated as an ENS name (the page normalizes it)
  if (/^@?[^\s/]+$/.test(s) && !/^(bc1|tb1|0x)/i.test(s)) return { chain: 'ens', name: s };
  return null;
}

// ---- the same key behind two address types ----
// A legacy 1... address and a native SegWit bc1q... (P2WPKH) address made from the same public key share
// its 20-byte hash. Spending from either one reveals the key that also guards the other.

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BECH = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));

function b58decode(s) {
  let n = 0n;
  for (const ch of s) { const v = B58.indexOf(ch); if (v < 0) return null; n = n * 58n + BigInt(v); }
  let h = n.toString(16); if (h.length % 2) h = `0${h}`;
  const lead = s.match(/^1*/)[0].length;
  return unhex('00'.repeat(lead) + (n ? h : ''));
}

function b58encode(bytes) {
  let n = BigInt(`0x${hex(bytes) || '0'}`);
  let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = `1${out}`; }
  return out;
}

function polymod(values) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= G[i];
  }
  return chk >>> 0;
}
const hrpExpand = (hrp) => [...hrp].map((c) => c.charCodeAt(0) >> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));

function convertBits(data, from, to, pad) {
  let acc = 0; let bits = 0; const out = []; const max = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v; bits += from;
    while (bits >= to) { bits -= to; out.push((acc >> bits) & max); }
  }
  if (pad && bits) out.push((acc << (to - bits)) & max);
  else if (!pad && (bits >= from || ((acc << (to - bits)) & max))) return null;
  return out;
}

/** bc1q... (witness v0, 20-byte program) for a 20-byte key hash. */
export function p2wpkhAddress(h160) {
  const data = [0, ...convertBits(h160, 8, 5, true)];
  const mod = polymod([...hrpExpand('bc'), ...data, 0, 0, 0, 0, 0, 0]) ^ 1; // bech32 (not bech32m) for v0
  const chk = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return `bc1${[...data, ...chk].map((d) => BECH[d]).join('')}`;
}

/** The 20-byte key hash inside a 1... or bc1q (P2WPKH) address, or null. Checksums are left to the explorer. */
export function keyHash(address, type) {
  if (type === 'p2pkh') {
    const b = b58decode(address);
    return b && b.length === 25 && b[0] === 0 ? b.slice(1, 21) : null;
  }
  if (type === 'p2wpkh') {
    const a = lc(address);
    if (polymod([...hrpExpand('bc'), ...[...a.slice(3)].map((c) => BECH.indexOf(c))]) !== 1) return null;
    const words = [...a.slice(3, -6)].map((c) => BECH.indexOf(c));
    if (words[0] !== 0) return null;
    const prog = convertBits(words.slice(1), 5, 8, false);
    return prog && prog.length === 20 ? Uint8Array.from(prog) : null;
  }
  return null;
}

/** 1... address for a 20-byte key hash. sha256 is async (WebCrypto), so this is too. */
export async function p2pkhAddress(h160, sha256 = webSha256) {
  const payload = Uint8Array.from([0, ...h160]);
  const check = (await sha256(await sha256(payload))).slice(0, 4);
  return b58encode(Uint8Array.from([...payload, ...check]));
}

async function webSha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

/** The other address type for the same key: 1... <-> bc1q... (P2WPKH). null for other types. */
export async function siblingAddress(address, type) {
  const h = keyHash(address, type);
  if (!h) return null;
  if (type === 'p2pkh') return { type: 'p2wpkh', address: p2wpkhAddress(h) };
  return { type: 'p2pkh', address: await p2pkhAddress(h) };
}

/** The output script for a raw pubkey: <push> pubkey OP_CHECKSIG. Its sha256 is the explorer's scripthash. */
export function p2pkScript(pubkey) {
  const k = lc(pubkey).trim();
  return `${k.length === 66 ? '21' : '41'}${k}ac`;
}

/** sats (number or bigint) -> "0.0912" style BTC string, up to 8 decimals. */
export function formatBtc(sats) {
  const s = BigInt(Math.round(Number(sats || 0)));
  const whole = s / 100000000n;
  const frac = (s % 100000000n).toString().padStart(8, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Sum mempool.space / esplora stats objects into one view. */
export function btcTotals(...statsList) {
  const t = { txCount: 0, spent: 0, balance: 0 };
  for (const st of statsList) {
    if (!st) continue;
    for (const part of [st.chain_stats, st.mempool_stats]) {
      if (!part) continue;
      t.txCount += Number(part.tx_count || 0);
      t.spent += Number(part.spent_txo_count || 0);
      t.balance += Number(part.funded_txo_sum || 0) - Number(part.spent_txo_sum || 0);
    }
  }
  return t;
}

const BTC_FIX_MOVE = 'Move the funds to a fresh address you have never used, ideally a new SegWit one (starts with bc1q). Then don\'t reuse it: when you spend, send the change to another new address. Most wallets do this for you if you just hit "receive" again.';
const BTC_FIX_EMPTY = 'Nothing to move. Just don\'t send new funds here: anything that lands on this address sits behind a key that\'s already public.';
const BTC_FIX_KEEP = 'Nothing to do. Keep it that way: once you spend from an address, treat it as used and let the change go to a new one.';
const TAPROOT_NOTE = 'Taproot (bc1p) is great for fees and privacy, but its outputs show the public key by design, so it\'s not the pick for long-term, quantum-cautious storage.';

/**
 * Classify a Bitcoin address.
 * @param {object} p
 * @param {string} p.address
 * @param {string} p.type          from btcType()
 * @param {object} p.stats         mempool.space /api/address/{addr} (or /api/scripthash for P2PK)
 * @param {object} [p.pubkeyStats] stats for a known P2PK output of the same key (genesis address)
 */
export function classifyBtc({ address, type, stats, pubkeyStats = null, sibling = null, siblingStats = null }) {
  const t = btcTotals(stats, pubkeyStats);
  // the same key's other address type (1... <-> bc1q...): if that one has spent, this key is out too
  const sib = sibling && siblingStats ? btcTotals(siblingStats) : null;
  if (sib && sib.spent > 0 && t.spent === 0 && !pubkeyStats && (type === 'p2pkh' || type === 'p2wpkh')) {
    return classifyBtcSibling({ address, type, t, sibling, sib });
  }
  const balance = formatBtc(t.balance);
  const base = {
    chain: 'btc', address, type, typeLabel: BTC_TYPES[type] || type,
    balance: `${balance} BTC`, balanceSats: t.balance, txCount: t.txCount, spentCount: t.spent, notes: [],
  };
  const holds = t.balance > 0;
  const knownKey = Boolean(pubkeyStats);

  if (t.txCount === 0 && !knownKey) {
    const r = { ...base, exposed: type === 'p2pk' || type === 'p2tr', risk: 'low' };
    if (type === 'p2tr') {
      r.reason = 'Never used and empty, so nothing is at stake. But a Taproot address carries the public key itself, so anything you send here is exposed from day one.';
      r.fix = [`If you want quantum-cautious storage, receive on a new bc1q address instead. ${TAPROOT_NOTE}`];
    } else if (type === 'p2pk') {
      r.reason = 'This public key has never been paid on-chain, so there\'s nothing behind it.';
      r.fix = [BTC_FIX_KEEP];
    } else {
      r.reason = 'This address has never been used, so nothing about its key is on-chain yet.';
      r.fix = [BTC_FIX_KEEP];
    }
    return r;
  }

  // key is in the output itself
  if (type === 'p2pk' || type === 'p2tr' || knownKey) {
    const why = type === 'p2tr'
      ? 'Taproot outputs show the public key directly'
      : knownKey ? 'This key was paid directly (pay-to-pubkey) back in the early days, so it\'s public'
        : 'Pay-to-pubkey outputs put the full public key on-chain';
    const r = { ...base, exposed: true };
    if (holds) {
      r.risk = 'high';
      r.reason = `${why}, and it still holds ${balance} BTC.`;
      r.fix = [BTC_FIX_MOVE];
    } else {
      r.risk = 'medium';
      r.reason = `${why}. Exposed but empty: there's nothing left to take.`;
      r.fix = [BTC_FIX_EMPTY];
    }
    if (type === 'p2tr') r.fix.push(TAPROOT_NOTE);
    if (knownKey) r.notes.push('Balance includes the coins paid straight to the public key. The 50 BTC genesis reward itself can never be spent.');
    return r;
  }

  // hash types (P2PKH, P2SH, P2WPKH, P2WSH): exposed once anything was spent
  const what = type === 'p2sh' || type === 'p2wsh' ? 'its script and public keys' : 'its public key';
  if (t.spent > 0) {
    const r = { ...base, exposed: true };
    if (holds) {
      r.risk = 'high';
      r.reason = `You've spent from this address before, which put ${what} on-chain, and it still holds ${balance} BTC.`;
      r.fix = [BTC_FIX_MOVE];
    } else {
      r.risk = 'medium';
      r.reason = `Spending from it put ${what} on-chain. Exposed but empty: there's nothing left to take.`;
      r.fix = [BTC_FIX_EMPTY];
    }
    return r;
  }

  const r = {
    ...base, exposed: false, risk: 'low',
    reason: 'It has only ever received, never spent, so the chain only has a hash of the key, not the key itself.',
    fix: [BTC_FIX_KEEP],
  };
  if (type === 'p2pkh') {
    r.notes.push('One catch: if the same key was ever paid directly with an old pay-to-pubkey output (common for 2009 and 2010 mining rewards), it\'s exposed anyway. That can\'t be seen from the address alone. If you have the raw public key, paste it here.');
  }
  return r;
}

function classifyBtcSibling({ address, type, t, sibling, sib }) {
  const balance = formatBtc(t.balance);
  const other = `${sibling.address.slice(0, 10)}…${sibling.address.slice(-6)}`;
  const r = {
    chain: 'btc', address, type, typeLabel: BTC_TYPES[type] || type,
    balance: `${balance} BTC`, balanceSats: t.balance, txCount: t.txCount, spentCount: t.spent, notes: [],
    exposed: true, sibling: sibling.address,
  };
  const why = `This address never spent, but the same key also controls ${other} (its ${sibling.type === 'p2wpkh' ? 'SegWit bc1q' : 'legacy 1...'} twin), which has spent, so the public key is already on-chain`;
  if (t.balance > 0) {
    r.risk = 'high';
    r.reason = `${why}, and this address still holds ${balance} BTC.`;
    r.fix = [BTC_FIX_MOVE];
  } else {
    r.risk = 'medium';
    r.reason = `${why}. This address is empty, so there's nothing here to take.`;
    r.fix = [BTC_FIX_EMPTY];
  }
  if (sib.balance > 0) r.notes.push(`The twin address ${other} holds ${formatBtc(sib.balance)} BTC behind the same exposed key. Move that too.`);
  return r;
}

const ETH_TAIL = 'On Ethereum every account that has sent a transaction has an exposed key, so moving only helps until you send from the new address. The real fix is a future protocol upgrade to quantum-safe signatures. Worth following, nothing to panic about today.';

/**
 * Classify an Ethereum address.
 * @param {object} p
 * @param {string} p.address
 * @param {object} p.info    Blockscout /api/v2/addresses/{addr} (null if the explorer has never seen it)
 * @param {number|null} p.sent  the account nonce (txs sent). null if unknown.
 * @param {boolean} [p.sentAny] fallback: at least one outgoing tx seen in the tx list
 */
export function classifyEth({ address, info, sent = null, sentAny = false, sentElsewhere = [], unchecked = [] }) {
  const wei = BigInt(info?.coin_balance || 0);
  const balance = formatEth(wei.toString());
  const delegated = info?.proxy_type === 'eip7702';
  const isContract = Boolean(info?.is_contract) && !delegated;
  const hasTokens = Boolean(info?.has_tokens);
  const base = {
    chain: 'eth', address: info?.hash || address, name: info?.ens_domain_name || null,
    type: isContract ? 'contract' : 'eoa',
    typeLabel: isContract ? 'smart contract' : delegated ? 'regular account with an EIP-7702 delegation' : 'regular account (EOA)',
    balance: `${balance} ETH`, balanceWei: wei.toString(), sentCount: sent, notes: [],
  };

  if (isContract) {
    return {
      ...base, exposed: null, risk: 'depends',
      reason: 'This is a smart contract. It has no private key of its own, so its risk comes down to whoever controls it.',
      fix: ['Check the keys that control it: the owner, or each signer for a multisig like a Safe. Paste those addresses here.'],
    };
  }

  const didSendHere = (sent ?? 0) > 0 || sentAny;
  // the same key signs on every EVM chain: a tx on an L2 exposes the mainnet address too
  const elsewhere = (sentElsewhere || []).filter((e) => e && e.count > 0);
  const didSend = didSendHere || elsewhere.length > 0;
  if (delegated) base.notes.push('It runs smart-account code through EIP-7702, but it\'s still a normal key underneath, so the same rules apply.');

  if (!didSend) {
    const r = {
      ...base, exposed: false, risk: 'low',
      reason: 'It has never sent a transaction, so only the address (a hash of the key) is public.',
      fix: ['Nothing to do for now. Sending even one transaction reveals the key, and that\'s how every Ethereum account works today.'],
    };
    if (unchecked?.length) r.notes.push(`Couldn't check ${unchecked.join(', ')} just now. The same key works on every EVM chain, so if this address ever sent a transaction there, its key is out too.`);
    return r;
  }

  const plural = (n) => `${Number(n).toLocaleString('en-US')} transaction${Number(n) === 1 ? '' : 's'}`;
  const r = { ...base, exposed: true };
  if (!didSendHere) {
    r.exposedOn = elsewhere.map((e) => e.chain);
    const where = elsewhere.map((e) => `${plural(e.count)} on ${e.chain}`).join(' and ');
    r.notes.push(`Never sent on Ethereum itself, but it has sent ${where}. The same key signs on every EVM chain, so those signatures reveal it here too.`);
  }
  if (wei > 0n) {
    r.risk = 'high';
    r.reason = didSendHere
      ? `It has sent ${sent ? plural(sent) : 'transactions'}, and each signature lets anyone recover the public key. It holds ${balance} ETH.`
      : `It has sent transactions on other EVM chains, and those signatures let anyone recover the public key. It holds ${balance} ETH on Ethereum.`;
    r.fix = ['If you want to prepare, move funds to a fresh address that has never sent a transaction.', ETH_TAIL];
  } else if (hasTokens) {
    r.risk = 'medium';
    r.reason = 'It has sent transactions, so the public key can be recovered from its signatures. No ETH left, but it holds tokens (some may be spam).';
    r.fix = ['If any of those tokens are worth something, treat this as high and move them to a fresh address.', ETH_TAIL];
  } else {
    r.risk = 'medium';
    r.reason = 'It has sent transactions, so the public key can be recovered from its signatures. Exposed but empty: there\'s nothing left to take.';
    r.fix = ['Nothing to move. Just know that anything sent here sits behind a public key.', ETH_TAIL];
  }
  return r;
}

export const RISK_LABEL = { low: 'Low', medium: 'Medium', high: 'High', depends: 'Depends' };
