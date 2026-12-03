import { runCheck, quantumError } from './quantum-api.js?v=3';
import { RISK_LABEL } from './quantum.js?v=3';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const short = (a) => (a.length > 20 ? `${a.slice(0, 10)}…${a.slice(-6)}` : a);

function explorerLink(r) {
  if (r.chain === 'eth') return `https://eth.blockscout.com/address/${r.address}`;
  return r.type === 'p2pk' ? null : `https://mempool.space/address/${r.address}`;
}

function render(r) {
  const link = explorerLink(r);
  const who = r.name ? `${r.name} · ${short(r.address)}` : short(r.address);
  const exposed = r.exposed === null ? 'Depends on who controls it' : r.exposed ? 'Yes' : 'Not yet';
  $('#result').innerHTML = `
    <p class="eyebrow">${r.chain === 'btc' ? 'Bitcoin' : 'Ethereum'} · ${esc(r.typeLabel)}</p>
    <p class="qaddr">${link ? `<a href="${esc(link)}" target="_blank" rel="noopener">${esc(who)}</a>` : esc(who)}</p>
    <p class="risk risk-${esc(r.risk)}"><span>Risk</span>${esc(RISK_LABEL[r.risk] || r.risk)}</p>
    ${r.risk === 'high' || r.risk === 'medium' ? '<p class="today">Safe today. This is about a future quantum computer, not a risk right now.</p>' : ''}
    <p class="why">${esc(r.reason)}</p>
    <dl class="facts">
      <div><dt>Public key on-chain</dt><dd>${esc(exposed)}</dd></div>
      <div><dt>Balance</dt><dd>${esc(r.balance)}</dd></div>
    </dl>
    <p class="eyebrow">The fix</p>
    ${r.fix.map((f) => `<p class="fix">${esc(f)}</p>`).join('')}
    ${r.notes.map((n) => `<p class="hint">${esc(n)}</p>`).join('')}
    <div class="actions">
      <button class="btn ghost" id="copy" type="button">Copy link</button>
      <a class="btn ghost" href="quantum.html">Check another</a>
    </div>`;
  $('#result').hidden = false;
  $('#copy').onclick = async (e) => {
    try { await navigator.clipboard.writeText(location.href); e.target.textContent = 'Copied'; } catch { e.target.textContent = 'Copy the URL from the address bar'; }
  };
}

async function run(input) {
  $('#error').hidden = true;
  $('#result').hidden = true;
  $('#busy').hidden = false;
  $('#go').disabled = true;
  try {
    const r = await runCheck(input);
    // shareable link: ?address=...
    const url = new URL(location.href);
    url.search = '';
    url.searchParams.set('address', String(input).trim());
    history.replaceState(null, '', url);
    render(r);
  } catch (e) {
    console.error(e);
    $('#error').textContent = quantumError(e);
    $('#error').hidden = false;
  } finally {
    $('#busy').hidden = true;
    $('#go').disabled = false;
  }
}

$('#qform').addEventListener('submit', (e) => {
  e.preventDefault();
  run(new FormData(e.target).get('address'));
});

const start = new URLSearchParams(location.search).get('address');
if (start) {
  $('#addr').value = start;
  run(start);
}
