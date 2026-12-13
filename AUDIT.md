# Quantum Wrapped audit (2026-12-13)

Repo: github.com/pedieth/quantum-wrapped @ `6ad7c54` (main). The live site https://quantum-wrapped.pages.dev/ serves byte-for-byte the same `docs/` files (checked with `cmp` on every HTML/JS/CSS file).
Fixes are on the local branch **`audit-fixes`**, which is committed and **not pushed or deployed**. No features were removed.
Tests: `node --test` gives **88/88 pass** (67 existing + 21 new in `tests/audit.test.js`). Two existing tests were updated on purpose; see "Tests" below.

Live measurements came from a sandbox in the EU (Cloudflare DUB edge), through `curl` and a Node harness that runs the repo's own `api.js`/`stats.js` (`/workspace/work/audit/live/run.mjs`, `q.mjs`). All calls were read-only.

---

## 1. Live load measurements

### Static site (fine overall)
| Asset | Wire size (br) | TTFB |
|---|---|---|
| `/` (index.html) | 1,396 B | 0.64 s |
| `css/style.css?v=6` | 2,525 B | 0.57 s |
| `js/app.js` + `api.js` + `stats.js` + `card.js` | 4,614 + 4,418 + 5,852 + 1,363 = 16.2 KB | ~0.54 s each |
| quantum page JS (5 modules) | 17.7 KB | ~0.54 s each |
| `img/banner.png` | 53 KB, used only for og:image (the page never loads it) | 0.74 s |

- Brotli compression is on. There are no web fonts (system-ui) and no heavy libraries. The only render-blocking resource is one 2.5 KB stylesheet.
- **Caching:** every asset is `cache-control: public, max-age=0, must-revalidate`, so each repeat visit revalidates all of them, even though every asset URL carries a `?v=` version.
- **Module waterfall:** recap is html → app.js → (api, stats, card), 3 round trips. Quantum is html → quantum-app → (quantum-api, quantum) → (api, stats), 4 round trips. About 0.54 s each from here.
- **`/quantum.html` returns 308 → `/quantum`** (Cloudflare Pages pretty URLs). Every in-app link to the quantum check pays one extra round trip.
- **Soft 404s:** any unknown path (`/robots.txt`, `/favicon.ico`, `/_headers`, `/nonexistent.js`) returns `index.html` with status 200.

### Data path (this is where the slowness is)
| Run | Time | Requests | JSON decoded | Result |
|---|---|---|---|---|
| vitalik.eth, 2026, **main** | **100.8 s** | 82 | 47.4 MB (≈18 KB/page on the wire) | sent **"2,000+"**, total "2,398+", gas **">0.4879"**, busiest day 1,110 txs, "stats since 2026-04-30" |
| vitalik.eth, 2026, **audit-fixes** | **65.0 s** | 25 | 16.2 MB | sent **4,348 (exact)**, total **4,942 (exact)**, gas **0.7177 (complete)**, busiest day 1,881, April 3,440 |
| vitalik.eth, all time, audit-fixes | 48.4 s | 27 | 20.5 MB | sent 5,979 exact (main shows 2,000+), total 78,575 (counter), first tx 2015-09-28, 11 y 2 m |
| nick.eth, 2026, main | 14.4 s | 9 | 5.5 MB | 115 sent / 133 total |
| nick.eth, 2026, audit-fixes (fresh /api budget) | 2.8 s | 6 | | identical numbers |
| nick.eth, 2026, audit-fixes (/api budget spent) | 23.6 s | 10 | | identical numbers; the 429 took 6 s to come back, and Blockscout pages took 5–8 s each at that moment |

Ground truth for vitalik 2026: `eth_getTransactionCount` at block 24136052 (last block before 2026-01-01 00:00 UTC) returned 0x65f = 1,631, and at latest returned 0x175b = 5,979, so 4,348 sent. That matches the txlist row count exactly.

Quantum check, live: genesis `1A1z…DivfNa` took 0.9 s and 2 requests (High, 107.835 BTC). `0xd8dA…6045` took 2.1 s (High, 5,979 sent). Both are correct.

**Rate limits observed (important):** Blockscout's v2 API allows 180 requests per window of under 1 minute. Its Etherscan-style `/api` and `/api/eth-rpc` share **10 requests per IP with `x-ratelimit-reset` ≈ 1,390,000 ms (about 23 minutes)**, on both eth.blockscout.com and explorer.optimism.io.

---

## 2. Problems found, fixes and guarding tests

### H1. Page caps undercount busy wallets: counts, gas and busiest stats are wrong (High)
**Evidence:** In the vitalik 2026 table above, main shows 2,000+ sent where the truth is 4,348 (−54%), gas 0.4879 vs 0.7177 ETH (−32%), and busiest day 1,110 vs 1,881. The sent walk stops at 40 pages × 50.
**Fix:**
- *Ethereum fast path* (`fetchTxList` in `api.js`): one `/api?module=account&action=txlist&startblock=<Jan 1 block>&sort=desc&offset=10000` call returns the whole year, in and out. Rows are mapped to the v2 shape (`fromTxList` in `stats.js`; fee = gasUsed × gasPrice, and failed txs still count). The token-transfers walk runs alongside as before. The one named counterparty gets its label and contract flag from one `/api/v2/addresses/{addr}` call (`labelTopCounterparty`). Exactly 10,000 rows counts as capped, never as complete. Any problem (non-array result, 429, timeout) falls back to the old walk, with no retries. The Jan 1 2026 block is hard-coded (`CHAINS.eth.yearStart`) to save a call from the small `/api` budget. The fast path is only enabled on `eth`, because OP-stack chains (Base, Optimism) add an L1 fee that txlist's gasUsed × gasPrice doesn't include.
- *Exact count on every chain* (`fetchSentTotal`): when the sent list is still capped, the nonce at the period's start block and end block gives the exact number sent. `computeRecap` only trusts it when it is ≥ the walked count. The new `sentCountComplete` flag drops the `+` from the count, while `sentComplete` still drives `>` on gas and "stats since". `totalCount` is now `max(total, sent)`.
**Tests:** `a capped sent walk uses the nonce delta…`, `capped walk on a chain without txlist…`, `eth year: txlist replaces the sent/all walks…`, `eth: "No transactions found"…`, `eth: txlist unavailable or rate-limited falls back…`, `eth: a full txlist page…is reported as capped`, `fromTxList maps…`.

### H2. Quantum check, ETH: keys exposed by transactions on other EVM chains are reported "Not yet / Low" (High, correctness)
**Evidence:** `0x08e3e4Fb3b53AB8BD8590902196d415163AAe9D9` has mainnet nonce 0 but 5,419,386 txs on Optimism. Main says "never sent… Low". The same secp256k1 key signs on every EVM chain, so its public key is recoverable.
**Fix:** when the mainnet nonce is 0 (and the address is not a contract), `checkEth` asks the nonce on Base, Arbitrum, Optimism, Polygon and Robinhood (8 s timeout, no retries). A nonzero nonce means `exposed: true`, with `exposedOn` set and a note naming the chain and count. Chains that fail are named in a note instead of being silently treated as "never sent". The audit-fixes branch reports this address as Medium (exposed, empty) in 6.3 s.
**Tests:** `classifyEth: never sent on Ethereum but sent on an L2…`, `runCheck ETH: mainnet nonce 0 checks the other EVM chains; a contract does not`.

### M3. Quantum check, BTC: the 1… / bc1q… twin of the same key is ignored (Medium, correctness)
**Evidence:** P2PKH and P2WPKH addresses of one key share its HASH160 (BIP173 vector: `1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH` ↔ `bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4`). If the user has spent from the bc1q twin, the 1… address's key is public too, but main says "only a hash is on-chain". This matters for "reused P2PKH/P2WPKH that has spent".
**Fix:** `keyHash`, `p2wpkhAddress`, `p2pkhAddress` and `siblingAddress` in `quantum.js` (base58 and bech32 in pure JS, sha256 through WebCrypto). `checkBtc` fetches the twin's stats on a best-effort basis, so a failure there doesn't break the check. `classifyBtc` marks the address exposed when the twin has spent, and notes the twin's balance.
**Tests:** `keyHash / siblingAddress: BIP173 vector…`, `classifyBtc: …the twin address of the same key spent -> exposed`, `runCheck BTC asks mempool.space about the twin too…`.
**Not covered:** the nested-SegWit `3…` twin. Deriving it needs RIPEMD-160, which isn't in WebCrypto. This is documented in the README.

### M4. Rate-limit handling wastes time and ignores Blockscout's header (Medium)
**Evidence:**
- `getJSON` retried a 429 up to 4 times (1.5 + 3 + 6 + 12 s backoff) even when `x-ratelimit-reset` said the window reopens in about 23 minutes.
- With the eth-rpc budget spent during testing, `nonceAt` took 6.3 s to fail.
- `x-ratelimit-reset`, the header Blockscout actually sends, was ignored.

**Fix:**
- `retryWait()` uses `Retry-After`, then `x-ratelimit-reset` (ms, when ≤ 60 s), then exponential backoff.
- A 429 whose reset is more than 60 s away throws `RateLimited` at once, carrying `resetMs`.
- A spent `/api` budget is remembered per explorer (`apiPaused`), so later recaps and checks in the tab skip straight to the walk or fallback.

**Tests:** `retryWait honours…`, `a 429 whose window resets in minutes fails at once…`, `once the /api budget is spent, later recaps…skip it`.

### M5. Year boundary after Dec 31 (Medium, lands in 19 days)
**Evidence:** walks start from "now". From 2027-01-01 on, the 2026 recap pages through 2027 txs first. They are filtered out, but they use up the page caps, and a "latest" nonce would count 2027 txs.
**Fix:** `periodBounds()` gives the year an end once that end is in the past. txlist gets `endblock`, and the nonce count uses the nonce at the Jan 1 2027 block.
**Tests:** `periodBounds: the year starts Jan 1 00:00 UTC…`, `eth year after Dec 31: txlist gets an endblock…`.
**Remaining:** on chains without the fast path, the v2 walk still starts at the newest tx. The counts stay right thanks to the nonce fix, but gas and busiest stats may be capped sooner in January.

### M6. Slow load for big wallets (Medium, partly fixed)
H1 brings vitalik from 100.8 s and 82 requests to 65 s and 25 requests. The remaining time is almost all the `token-transfers?filter=from` walk (20 sequential pages at 1.5–8 s each).
**Not done (recommendation):** use `/api?module=account&action=tokentx` (one call) and run `isSpamToken` on the top candidates through `/api/v2/tokens/{addr}`. This changes how `distinctTokens` (which feeds the persona) is computed, so I left it for a product decision. It would also use more of the small `/api` budget.

### L7. Partial recaps were cached for the whole session (Low)
`app.js` cached the promise even when the recap came back `partial` (rate-limited). Switching periods and back kept showing the gaps.
**Fix:** `rememberRecap()` in `api.js` drops failed and partial recaps. **Test:** `rememberRecap keeps good recaps, forgets failed and partial ones`.

### L8. "It has sent 1 transactions" (Low)
**Fix:** singular/plural in `classifyEth`. **Test:** `classifyEth: one transaction reads "1 transaction"`.

### L9. No asset caching, module waterfall (Low, perf)
**Fix:**
- `docs/_headers` gives `/js/*` and `/css/*` `max-age=3600` and `/img/*` one day (Cloudflare Pages only). HTML still revalidates on every visit.
- `<link rel="modulepreload">` for the whole module graph on both pages, plus `preconnect` to eth.blockscout.com.
- All `?v=` versions are bumped consistently (stats 9, api 11, app 11, card 5, quantum/quantum-api/quantum-app 4).

**Test:** `every ?v= reference to a file agrees…` (stops a module loading twice under two versions and stale cache) and `Pages extras exist…`.

### L10. Soft 404s (Low)
**Fix:** `docs/404.html` (absolute paths), so Pages returns a real 404. The app only uses `/` and `/quantum.html` with query params, so nothing relies on the SPA fallback. **Test:** `Pages extras exist…`.

### L11. Docs drift (Low)
- The README said page caps were 20/10; the code uses 40/20.
- `scripts/recap.mjs` usage still listed `gnosis`, and its CLI output kept the unlabelled counterparty.

**Fix:** updated the README (fast path, caps, nonce count, rate limits, twin and cross-chain checks, `_headers`). `recap.mjs` now labels the counterparty.

### Not changed, flagged
- **`quantum.html` → 308 → `/quantum`** adds one round trip per click. Switching links to `quantum` would break `python3 -m http.server` local dev, so I left it for you to decide.
- **`docs/CNAME` = `wrapped.pedi.loc.cc`**, an old GitHub Pages custom domain. It's harmless on Cloudflare Pages; remove it if it's stale.
- **The UTC year boundary** is by design and documented. In UTC+ zones, early-morning Jan 1 local txs count in the previous year.
- **ENS:** resolution looked correct. `api.ensdata.net` returned a Cloudflare 403 from this sandbox; the race with ensideas and the BENS/search fallbacks cover it. The BENS owner fallback (names with no addr record show the owner's wallet) is a deliberate product choice.
- **Exposure logic otherwise matches the spec.** ETH uses the nonce, which also catches EIP-7702 authorizations; the sent-list fallback misses those. BTC treats P2PK and Taproot as always exposed, and hash types as exposed after any confirmed or mempool spend. Genesis is special-cased. Off-chain signatures (permit, SIWE) can also reveal a key, and that is out of scope.
- **XSS:** every API string is passed through `esc()` before going into HTML. No issues found.

---

## 3. Tests
- `node --test` gives **88 pass, 0 fail** (Node 22.23).
- New: `tests/audit.test.js` (21 tests: all the regression tests named above).
- Updated:
  - `tests/period.test.js` "year: same requests as before" now runs on `base`. Ethereum intentionally tries txlist first; the fast path has its own tests.
  - `tests/resolve.test.js` "lists load in parallel" now matches the new code (the three walks still go through `Promise.allSettled` together on fallback).
- `node --check` passes for `app.js`, `card.js` and `quantum-app.js`. No test imports these three DOM modules.

## 4. Unverified
- **No browser run.** There is no headless browser in the sandbox, so the slide UI, modulepreload and `_headers` behaviour weren't checked visually. Before deploying, run `npx serve docs` and click through a recap and a quantum check.
- **Base, Arbitrum, Polygon and Robinhood explorers** answered every request from this sandbox with a Cloudflare challenge, so the nonce count and cross-chain checks are untested live on those chains. They degrade to "Couldn't check X" in the result, or to the old walk. Optimism and Ethereum were verified live.
- **Arbitrum and Polygon** could probably use the txlist fast path too: gasUsed × gasPrice should be the full fee there, but I couldn't confirm it, so it is only enabled on `eth`.
- **The `/api` budget (10 per ~23 min per IP)** is shared by txlist, block lookups and eth-rpc. Once a user goes past it, they get the old walk speed again, and the first 429 can take a few seconds to come back.
- I didn't find a live BTC address whose twin has spent while it hasn't. The twin logic is checked against the BIP173 vector and with mocked stats.
- The later live re-check of vitalik's quantum result on the fixed branch hit the eth-rpc budget (from my own testing). It fell back correctly to the sent list (High, exposed) but without the count.

## Files changed (branch `audit-fixes`, commits b837dec, 43b4014 and the AUDIT.md commits on top of `6ad7c54`)
`docs/js/api.js`, `docs/js/stats.js`, `docs/js/quantum.js`, `docs/js/quantum-api.js`, `docs/js/app.js`, `docs/js/card.js`, `docs/js/quantum-app.js`, `docs/index.html`, `docs/quantum.html`, `docs/_headers` (new), `docs/404.html` (new), `scripts/recap.mjs`, `README.md`, `tests/audit.test.js` (new), `tests/period.test.js`, `tests/resolve.test.js`, `AUDIT.md` (this file).
