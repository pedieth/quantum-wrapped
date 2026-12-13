import { CHAINS, resolveAddress, loadRecap, errorMessage, rememberRecap } from './api.js?v=11';
import { shareText, shortAddr, isAddress, parsePeriod, recapUrl, YEAR } from './stats.js?v=9';
import { drawCard } from './card.js?v=5';

const SITE = 'https://quantum-wrapped.pages.dev/';
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const fmt = (n) => Number(n).toLocaleString('en-US');

function show(id) {
  for (const el of ['#start', '#loading', '#story']) $(el).hidden = el !== id;
}

function fail(msg) {
  show('#start');
  $('#error').textContent = msg;
  $('#error').hidden = false;
}

const selectedPeriod = () => parsePeriod(document.querySelector('input[name=period]:checked')?.value);

// start screen copy follows the period toggle
function setPeriodCopy(period) {
  const all = period === 'all';
  $('#start .eyebrow').textContent = all ? 'All-time on-chain recap' : `${YEAR} on-chain recap`;
  $('#form button[type=submit]').textContent = all ? 'Unwrap my history' : 'Unwrap my year';
  document.title = all ? 'Quantum Wrapped · Since day one' : `Quantum Wrapped ${YEAR}`;
}

// The wallet on screen, so the period switch can reload it in place.
// Recaps are cached per wallet, chain and period: switching back is instant and costs no requests.
let current = null;
let runId = 0;
const recaps = new Map();
const addresses = new Map();

async function run(input, chain, period = 'year') {
  period = parsePeriod(period);
  const id = ++runId;
  const stale = () => id !== runId;
  $('#error').hidden = true;
  show('#loading');
  $('#load-label').textContent = 'Finding wallet…';
  $('#bar-fill').style.width = '0%';
  try {
    const raw = String(input || '').trim();
    // set before resolving, so a switch while an ENS name resolves reloads this wallet, not the last one
    current = { input: raw, chain };
    const akey = `${chain}:${raw.toLowerCase()}`;
    const address = addresses.get(akey) || await resolveAddress(raw, chain);
    if (stale()) return;
    if (!address) { current = null; return fail('That doesn\'t look like a 0x address or an ENS name we could resolve.'); }
    addresses.set(akey, address);
    const name = isAddress(raw) ? null : raw;

    const url = new URL(recapUrl(location.href, { address: name || address, chain, period }));
    history.replaceState(null, '', url);

    const key = `${chain}:${address.toLowerCase()}:${period}`;
    let pending = recaps.get(key);
    if (!pending) {
      pending = loadRecap(address, chain, {
        period,
        onProgress: (f, label) => {
          if (stale()) return;
          $('#load-label').textContent = label;
          $('#bar-fill').style.width = `${Math.round(f * 100)}%`;
        },
      });
      // a run that was switched away from keeps loading and lands in the cache for later;
      // failed and partial recaps are dropped from the cache so the next visit retries
      rememberRecap(recaps, key, pending);
    }
    const recap = await pending;
    if (stale()) return;
    renderStory(recap, { chain, name, shareUrl: url.toString(), input: name || address });
  } catch (e) {
    if (stale()) return;
    console.error(e);
    fail(errorMessage(e));
  }
}

// flip the toggle from code (the button on the last slide) exactly as a tap would
function setPeriod(period) {
  const el = document.querySelector(`input[name=period][value=${parsePeriod(period)}]`);
  if (el.checked) return;
  el.checked = true;
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function slidesFor(r, ctx) {
  const chainName = CHAINS[ctx.chain].name;
  const who = ctx.name || shortAddr(r.address);
  const all = r.period === 'all';
  const when = all ? 'since day one' : `in ${r.year}`;
  const partial = r.coveredFrom
    ? (all
      ? `<p class="sub">Big wallet! Based on activity from ${esc(r.coveredFrom)} onward, older history wasn't loaded.</p>`
      // legacy 2026 copy, kept byte for byte
      : `<p class="sub">Big wallet! Based on activity from ${esc(r.coveredFrom)} onward — older ${r.year} history wasn't loaded.</p>`)
    : '';
  const s = [];

  s.push({ a: '#ff3d8b', b: '#8b5cf6', html: `
    <p class="eyebrow">${esc(chainName)} · ${all ? 'Since day one' : r.year}</p>
    <p class="mid">${esc(who)}</p>
    <p class="hero grad">${all ? 'Your history' : 'Your year'},<br>wrapped.</p>
    <p class="sub">Tap or swipe →</p>` });

  if (all && r.firstTx) {
    const first = new Date(r.firstTx).toUTCString().slice(0, 16);
    const link = r.firstTxHash ? `${CHAINS[ctx.chain].explorer}/tx/${r.firstTxHash}` : null;
    s.push({ a: '#22d3ee', b: '#ff3d8b', html: `
      <p class="eyebrow">Day one</p>
      <p class="mid">${link ? `<a href="${esc(link)}" target="_blank" rel="noopener">${esc(first)}</a>` : esc(first)}</p>
      <p>Your first transaction on ${esc(chainName)}.</p>
      ${r.age ? `<p class="mid grad">${esc(r.age.label)}</p><p>on-chain, and counting.</p>` : ''}` });
  }

  if (r.totalCount) {
    s.push({ a: '#8b5cf6', b: '#22d3ee', html: `
      <p class="eyebrow">Transactions</p>
      <p class="big">${fmt(r.totalCount)}${r.totalComplete ? '' : '+'}</p>
      <p>transactions touched this wallet ${when}${r.sentCount ? `, ${fmt(r.sentCount)}${(r.sentCountComplete ?? r.sentComplete) ? '' : '+'} of them sent by you` : ''}.</p>
      ${r.firstTx && !all ? `<p class="sub">Your first move of the year: ${esc(new Date(r.firstTx).toUTCString().slice(0, 16))}.</p>` : ''}
      ${partial}` });
  }

  if (r.sentCount) {
    s.push({ a: '#f59e0b', b: '#ff3d8b', html: `
      <p class="eyebrow">Gas</p>
      <p class="big">${r.sentComplete ? '' : '>'}${esc(r.gasEth)}</p>
      <p>${esc(r.symbol || 'ETH')} burned on fees across ${fmt(r.sentCount)}${(r.sentCountComplete ?? r.sentComplete) ? '' : '+'} transactions you sent.</p>
      ${partial}` });
  }

  if (r.busiestDay && r.busiestMonth) {
    const day = new Date(`${r.busiestDay.date}T00:00:00Z`).toUTCString().slice(0, 16);
    s.push({ a: '#22d3ee', b: '#10b981', html: `
      <p class="eyebrow">Busiest</p>
      <p class="mid">${esc(r.busiestMonth.name)}</p>
      <p>${all ? `was your busiest month, with ${fmt(r.busiestMonth.count)} transactions sent.` : `was your month — ${fmt(r.busiestMonth.count)} transactions sent.`}</p>
      <p class="mid">${esc(day)}</p>
      <p>was your wildest day: ${fmt(r.busiestDay.count)} txs. Active on ${fmt(r.activeDays)} days total.</p>
      ${partial}` });
  }

  if (r.topTokens.length) {
    s.push({ a: '#10b981', b: '#8b5cf6', html: `
      <p class="eyebrow">Top tokens you moved</p>
      <ul class="list">${r.topTokens.map((t, i) => `<li><b>${i + 1}</b>${esc(t.symbol)}<small>${fmt(t.count)} transfers</small></li>`).join('')}</ul>
      <p class="sub">${fmt(r.distinctTokens)} different tokens sent ${all ? 'since day one' : 'this year'}.${all && r.tokenTransfersCount ? ` ${fmt(r.tokenTransfersCount)} token transfers have touched this wallet in total, spam included.` : ''}</p>` });
  }

  if (r.topCounterparty) {
    const cp = r.topCounterparty;
    const link = `${CHAINS[ctx.chain].explorer}/address/${cp.hash}`;
    s.push({ a: '#8b5cf6', b: '#ff3d8b', html: `
      <p class="eyebrow">Your go-to ${cp.isContract ? 'contract' : 'address'}</p>
      <p class="mid"><a href="${esc(link)}" target="_blank" rel="noopener">${esc(cp.label || shortAddr(cp.hash))}</a></p>
      <p>${fmt(cp.count)} transactions sent its way. Out of ${fmt(r.distinctCounterparties)} places you interacted with.</p>` });
  }

  const text = shareText(r, chainName, ctx.shareUrl.startsWith(SITE) ? ctx.shareUrl : SITE);
  s.push({ a: '#ff3d8b', b: '#22d3ee', share: true, html: `
    <p class="eyebrow">Your ${all ? 'all-time' : r.year} persona</p>
    <p class="mid grad">${esc(r.persona.label)}</p>
    <p class="sub">${esc(r.persona.blurb)}</p>
    <canvas id="card" width="1080" height="1080"></canvas>
    <div class="actions">
      <button class="btn ghost" id="share" type="button" hidden>Share image</button>
      <a class="btn ghost" id="dl" download="quantum-wrapped-${all ? 'all-time' : r.year}.png" href="#">Download PNG</a>
      <a class="btn" id="tweet" target="_blank" rel="noopener" href="https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}">Share on X</a>
    </div>
    <p class="hint"><button class="linkish" id="other-period" type="button">${all ? `See just ${r.year}` : 'See since day one'}</button> · <a href="./${all ? '?period=all' : ''}">↺ Try another wallet</a></p>` });
  return s;
}

function renderStory(r, ctx) {
  const slides = slidesFor(r, ctx);
  $('#slides').innerHTML = slides.map((s) =>
    `<article class="slide" style="--a:${s.a};--b:${s.b}">${s.html}</article>`).join('');
  $('#dots').innerHTML = slides.map(() => '<i></i>').join('');
  $('#partial').hidden = !r.partial;
  show('#story');

  const canvas = $('#card');
  drawCard(canvas, r, { chainName: CHAINS[ctx.chain].name, name: ctx.name });
  $('#other-period').onclick = () => setPeriod(r.period === 'all' ? 'year' : 'all');
  $('#dl').addEventListener('click', (e) => {
    e.currentTarget.href = canvas.toDataURL('image/png');
  });

  // Native share sheet with the actual image, where the browser supports it.
  const toFile = () => new Promise((res) => canvas.toBlob(
    (b) => res(b && new File([b], `quantum-wrapped-${r.period === 'all' ? 'all-time' : r.year}.png`, { type: 'image/png' })), 'image/png'));
  const shareBtn = $('#share');
  const probe = typeof File !== 'undefined' && new File([], 'x.png', { type: 'image/png' });
  if (navigator.canShare && probe && navigator.canShare({ files: [probe] })) {
    shareBtn.hidden = false;
    shareBtn.addEventListener('click', async () => {
      const file = await toFile();
      if (!file) return;
      const url = ctx.shareUrl.startsWith(SITE) ? ctx.shareUrl : SITE;
      try {
        await navigator.share({ files: [file], text: shareText(r, CHAINS[ctx.chain].name, url) });
      } catch { /* user dismissed */ }
    });
  }

  const els = [...document.querySelectorAll('.slide')];
  const dots = [...document.querySelectorAll('#dots i')];
  let i = 0;
  const go = (n) => {
    i = Math.max(0, Math.min(els.length - 1, n));
    els.forEach((el, k) => el.classList.toggle('active', k === i));
    dots.forEach((d, k) => d.classList.toggle('on', k <= i));
  };
  go(0);
  window.wrapped = { go, count: els.length, recap: r };

  $('#prev').onclick = () => go(i - 1);
  $('#next').onclick = () => go(i + 1);
  document.onkeydown = (e) => {
    if (e.target.closest && e.target.closest('input, textarea')) return;
    if (e.key === 'ArrowRight') go(i + 1);
    if (e.key === 'ArrowLeft') go(i - 1);
  };
  $('#slides').onclick = (e) => {
    if (e.target.closest('a, button, canvas')) return;
    go(e.clientX < window.innerWidth / 3 ? i - 1 : i + 1);
  };
  let x0 = null;
  $('#slides').ontouchstart = (e) => { x0 = e.touches[0].clientX; };
  $('#slides').ontouchend = (e) => {
    if (x0 === null) return;
    const dx = e.changedTouches[0].clientX - x0;
    if (Math.abs(dx) > 40) { e.preventDefault(); go(dx < 0 ? i + 1 : i - 1); }
    x0 = null;
  };
}

$('#form').addEventListener('submit', (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  run(fd.get('address'), fd.get('chain'), selectedPeriod());
});

for (const el of document.querySelectorAll('input[name=period]')) {
  el.addEventListener('change', () => {
    const period = selectedPeriod();
    setPeriodCopy(period);
    // a wallet on screen (or loading) reloads in the new period, no page reload
    if (current && $('#start').hidden) return run(current.input, current.chain, period);
    // otherwise just keep the address bar shareable
    const u = new URL(location.href);
    if (period === 'all') u.searchParams.set('period', 'all'); else u.searchParams.delete('period');
    history.replaceState(null, '', u);
  });
}

// shareable links: ?address=0x...&chain=eth[&period=all]
const params = new URLSearchParams(location.search);
const chainParam = CHAINS[params.get('chain')] ? params.get('chain') : 'eth';
const periodParam = parsePeriod(params.get('period'));
document.querySelector(`input[name=chain][value=${chainParam}]`).checked = true;
document.querySelector(`input[name=period][value=${periodParam}]`).checked = true;
setPeriodCopy(periodParam);
if (params.get('address')) {
  $('#addr').value = params.get('address');
  run(params.get('address'), chainParam, periodParam);
}
