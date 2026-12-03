// Pure logic for the quantum check: what kind of address this is, whether its public key
// is already on-chain, and what to do about it. No DOM, no fetch, so it runs under `node --test`.
//
// Background: a big enough quantum computer could, some day, work out a private key from a
// public key. Most addresses only show a hash of the key until you spend from them, so the
// question is simply "has this key been revealed yet, and is anything still sitting behind it".

import { isAddress, formatEth } from './stats.js?v=8';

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
export function classifyBtc({ address, type, stats, pubkeyStats = null }) {
  const t = btcTotals(stats, pubkeyStats);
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

const ETH_TAIL = 'On Ethereum every account that has sent a transaction has an exposed key, so moving only helps until you send from the new address. The real fix is a future protocol upgrade to quantum-safe signatures. Worth following, nothing to panic about today.';

/**
 * Classify an Ethereum address.
 * @param {object} p
 * @param {string} p.address
 * @param {object} p.info    Blockscout /api/v2/addresses/{addr} (null if the explorer has never seen it)
 * @param {number|null} p.sent  the account nonce (txs sent). null if unknown.
 * @param {boolean} [p.sentAny] fallback: at least one outgoing tx seen in the tx list
 */
export function classifyEth({ address, info, sent = null, sentAny = false }) {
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

  const didSend = (sent ?? 0) > 0 || sentAny;
  if (delegated) base.notes.push('It runs smart-account code through EIP-7702, but it\'s still a normal key underneath, so the same rules apply.');

  if (!didSend) {
    return {
      ...base, exposed: false, risk: 'low',
      reason: 'It has never sent a transaction, so only the address (a hash of the key) is public.',
      fix: ['Nothing to do for now. Sending even one transaction reveals the key, and that\'s how every Ethereum account works today.'],
    };
  }

  const r = { ...base, exposed: true };
  if (wei > 0n) {
    r.risk = 'high';
    r.reason = `It has sent ${sent ? `${Number(sent).toLocaleString('en-US')} transactions` : 'transactions'}, and each signature lets anyone recover the public key. It holds ${balance} ETH.`;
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
