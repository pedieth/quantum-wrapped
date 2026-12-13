# Quantum Wrapped

[![test](https://github.com/pedieth/quantum-wrapped/actions/workflows/test.yml/badge.svg)](https://github.com/pedieth/quantum-wrapped/actions/workflows/test.yml) [![codeql](https://github.com/pedieth/quantum-wrapped/actions/workflows/codeql.yml/badge.svg)](https://github.com/pedieth/quantum-wrapped/actions/workflows/codeql.yml) [![live-smoke](https://github.com/pedieth/quantum-wrapped/actions/workflows/live-smoke.yml/badge.svg)](https://github.com/pedieth/quantum-wrapped/actions/workflows/live-smoke.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

<p align="center">
  <img src="docs/img/banner.png" alt="Quantum Wrapped" width="640">
</p>

Your on-chain year, plus a quantum check for your address. Formerly Wallet Wrapped.

The yearly recap is Spotify Wrapped, but for your wallet. Paste an address (or an ENS name), pick a chain (Ethereum, Base, Arbitrum, Optimism, Polygon or Robinhood Chain), and flip through your 2026 on-chain year (or switch to Since day one for the wallet's whole history): transactions, gas burned, busiest day and month, the tokens you moved most, the contract you kept going back to, and a persona. The last slide is a share card you can download or post.

The quantum check tells you whether a Bitcoin or Ethereum address already has its public key on-chain, how much is sitting behind it, and the simple fix.

Site: https://quantum-wrapped.pages.dev/ (quantum check: https://quantum-wrapped.pages.dev/quantum.html)

It's a static page. No backend, no wallet connect, no API keys.

## How it works

Everything runs in the browser against the public [Blockscout](https://www.blockscout.com/) v2 API (`eth.blockscout.com`, `base.blockscout.com`, `arbitrum.blockscout.com`, `explorer.optimism.io`, `polygon.blockscout.com`, `robinhoodchain.blockscout.com`):

- `/addresses/{addr}/transactions?filter=from`: txs you sent. Gas, busiest day/month, top counterparty and first tx come from these.
- `/addresses/{addr}/transactions`: everything that touched the address, for the total count.
- `/addresses/{addr}/token-transfers?filter=from`: tokens you sent, for the top-tokens slide. Spam contracts fake Transfer events from big wallets, so a transfer only counts if it happened in a tx you sent. Tokens with fewer than 50 holders or spammy names are skipped, and the same symbol from different contracts counts once.
- `/search?q=name.eth`: ENS lookup.

On Ethereum the two transaction lists come from one request instead: the explorer's Etherscan-style `/api?module=account&action=txlist&startblock=<Jan 1 block>` returns the whole year (up to 10,000 txs) at once, and the top counterparty's label is looked up with one `/api/v2/addresses/{addr}` call. That endpoint shares a small per-IP budget (about 10 calls per half hour) with `/api/eth-rpc`, so it is tried once, without retries, and anything unexpected falls back to the page walk. It is only used where `gasUsed * gasPrice` is the whole fee; OP-stack chains add an L1 fee it does not include.

Lists are walked newest to oldest until they cross Jan 1 2026 (UTC) or hit a page cap (40 pages for sent txs, 20 for the others, 50 items each). After Dec 31 the year also gets an end block, so the next year's txs are never counted. Requests are spaced out and 429s back off and retry (honouring `Retry-After` and Blockscout's `x-ratelimit-reset`; a window that resets minutes away fails at once). If the sent list is capped, the exact number of txs sent in the period comes from the account nonce at Jan 1 and now (`eth_getTransactionCount` at a block). If a cap is hit before Jan 1, the recap says so: counts get a `+` unless the nonce made them exact, gas gets a `>`, and the first-tx stat is dropped instead of guessed. Slides with nothing to show are skipped. Partial recaps are not cached, so switching periods retries them.

### Since day one

The switch at the top of the Recap tab flips between 2026 (the default) and Since day one. Since day one runs the same slides over the wallet's whole history and adds its first transaction and how long it has been on-chain. It walks the same lists with the same page caps, just without stopping at Jan 1, and makes two cheap extra calls:

- `/addresses/{addr}/transactions?sort=block_number&order=asc`: one page, oldest first. Its first item is the wallet's first transaction, in or out.
- `/addresses/{addr}/counters`: exact all-time `transactions_count` and `token_transfers_count`. Blockscout's counters can lag or read 0 for wallets it hasn't counted yet, so the counter is only used when the walk was capped and the counter is above what the walk already saw. Otherwise the walk's own count is shown, with a `+` if it was capped.

If either call fails the recap still shows, flagged as partial, and the first transaction falls back to the walk only when the walk reached the very first tx. Switching periods doesn't reload the page, and each period's recap is cached, so switching back is instant.

All the number crunching lives in `docs/js/stats.js` as pure functions, so it's easy to test and reuse.

Persona rules (first match wins): Ghost (no sent txs) → Degen (500+ sent, or 200+ with 15+ tokens) → Gas Guzzler (≥0.25 ETH gas) → Explorer (25+ distinct counterparties) → Diamond Hands (≤10 sent) → Token Collector (8+ tokens) → Steady Stacker.

Shareable links: `?address=0x…&chain=eth` (or `base`, `arbitrum`, `optimism`, `polygon`, `robinhood`, or an ENS name as the address). Add `&period=all` for Since day one; links without it open 2026, so older links keep working.

## Quantum check

`quantum.html` takes a Bitcoin address (`1…`, `3…`, `bc1q…`, `bc1p…`, or a raw public key in hex), an Ethereum `0x` address, or an ENS name. Public data only, nothing stored.

No quantum computer can do this today. A big enough one could, some day, work out a private key from a public key. Most addresses only show a hash of the key until you spend from them, so the check answers "is the key out yet, and is anything still behind it".

Bitcoin, via [mempool.space](https://mempool.space/docs/api/rest) (`/api/address/{addr}`, and `/api/scripthash/{sha256(script)}` for pay-to-pubkey):

- P2PK and Taproot (`bc1p`): the key is in the output itself, so exposed whenever it holds funds.
- P2PKH (`1`), P2SH (`3`), P2WPKH and P2WSH (`bc1q`): exposed once the address has spent (confirmed or in the mempool). Never spent means only the hash is on-chain.
- The genesis address `1A1z…DivfNa` is a special case: its key was paid directly in the genesis block, so it's exposed even though the address never spent.
- A `1…` address and a `bc1q…` (P2WPKH) address of the same key share its hash, so the check also looks up the twin address. If the twin has spent, the key is exposed for both. (A nested SegWit `3…` twin can't be derived without RIPEMD-160 and isn't checked.)

Ethereum, via Blockscout (`/api/v2/addresses/{addr}` for balance and contract status, `eth_getTransactionCount` on `/api/eth-rpc` for the nonce, the sent-tx list as a fallback). An account that has sent any transaction has a recoverable public key. EIP-7702 accounts count as regular accounts. The same key signs on every EVM chain, so when the mainnet nonce is 0 the check also asks Base, Arbitrum, Optimism, Polygon and Robinhood Chain for theirs; a transaction on any of them exposes the key, and a chain that can't be reached is named in the result. Contracts have no key; their risk is whoever controls them.

Risk: exposed and holding funds = High, exposed but empty = Medium, never exposed = Low. On Ethereum an exposed account with no ETH but some tokens is Medium with a note.

The fix: move to a fresh, never-used address (for Bitcoin a new `bc1q`, and don't reuse it). On Ethereum that only helps until you send again; the real fix is a future protocol upgrade.

Shareable links: `quantum.html?address=bc1q…` (or `0x…`, or `name.eth`).

Classification lives in `docs/js/quantum.js` as pure functions; fetching is in `docs/js/quantum-api.js`.

## Run locally

```sh
npx serve docs
# or
python3 -m http.server -d docs 8000
```

Tests (Node 18+):

```sh
node --test
```

Print a recap in the terminal with the same code:

```sh
node scripts/recap.mjs vitalik.eth eth
```

## Layout

```
docs/            the site (GitHub Pages serves this)
  index.html     yearly recap
  quantum.html   quantum check
  css/style.css
  js/stats.js    pure stats + persona logic
  js/api.js      Blockscout client, pagination, retries
  js/card.js     share card canvas
  js/app.js      UI and slides
  js/quantum.js       pure quantum check logic
  js/quantum-api.js   mempool.space + Blockscout fetch for the check
  js/quantum-app.js   quantum check UI
tests/           node:test specs
scripts/         CLI recap, live smoke check
```

## Deploy

Production is the Cloudflare Pages project `quantum-wrapped` (https://quantum-wrapped.pages.dev), deployed by direct upload of `docs/`. Merging to `main` does not deploy by itself. The owner's deploy script follows this order:

1. Refuse if the working tree is dirty or `node --test` fails.
2. Record the current production deployment id as the rollback target.
3. Upload `docs/`. The equivalent command is `npx wrangler pages deploy docs --project-name=quantum-wrapped --branch=main`.
4. Run `scripts/smoke.sh <deployment-url> docs` and `scripts/smoke.sh https://quantum-wrapped.pages.dev docs`.
5. If either smoke fails, roll back automatically: `POST /accounts/<account>/pages/projects/quantum-wrapped/deployments/<previous-id>/rollback`. The Cloudflare dashboard has the same action under Deployments → ⋯ → Rollback.

`scripts/smoke.sh` is read-only. It checks for a real 404, that `/` and `/quantum` answer 200, that every module and stylesheet answers 200 with its `_headers` cache rule, and that the served bytes equal `docs/`. `.github/workflows/live-smoke.yml` runs it every 6 hours. A "differs from docs" failure there means `main` and production disagree.

CI (`test.yml`) runs on every push and PR: the tests, a syntax check of the DOM modules, and a gitleaks secret scan. `codeql.yml` scans the JS, and Dependabot keeps the pinned actions current.

`docs/_headers` gives versioned JS/CSS an hour of browser cache on Cloudflare Pages, and `docs/404.html` makes unknown paths a real 404. Every `?v=` reference to a file must agree (a test checks it); bump the version whenever a file changes.

## Caveats

- Very active wallets won't be fully covered by the page caps; the recap shows how far back it got.
- Gas is the fee field Blockscout reports for txs the address sent. Sponsored/relayed txs where someone else paid don't count.
- Some of the Blockscout instances (Base, Arbitrum, Polygon) sit behind Cloudflare, which occasionally challenges requests. If that happens, try again later.

## Credits

Data from [Blockscout](https://www.blockscout.com/) and [mempool.space](https://mempool.space/). Built by [pedieth](https://github.com/pedieth) · [@Pedi_eth](https://x.com/Pedi_eth).

MIT
