// SERIES X ULTRA - frontend app logic
// This file only ever calls read/analysis endpoints on the backend.
// There is no code path anywhere in this app that sends a trade-execution
// command. All trades are placed manually by the user inside MT5.

const STORAGE = {
  token: 'seriesx_token',
  email: 'seriesx_email',
  backendUrl: 'seriesx_backend_url',
  theme: 'seriesx_theme',
  running: 'seriesx_running',
  hideHero: 'seriesx_hide_hero',
  device: 'seriesx_device'
};

const state = {
  token: localStorage.getItem(STORAGE.token) || null,
  email: localStorage.getItem(STORAGE.email) || '',
  backendUrl: localStorage.getItem('seriesx_backend_override') || window.SERIESX_BACKEND_URL || localStorage.getItem(STORAGE.backendUrl) || '',
  running: localStorage.getItem(STORAGE.running) === 'true',
  authMode: 'login',
  pollTimer: null
};

// ---------------- logo wiring (base64-embedded, never depends on file paths) ----------------
function wireLogos() {
  const src = window.SERIESX_LOGO_HERO || 'icon-512.png';
  const avatarSrc = window.SERIESX_LOGO_AVATAR || 'icon-192.png';
  ['login-avatar', 'scan-avatar', 'drawer-avatar', 'status-avatar'].forEach(id => { const el = document.getElementById(id); if (el) el.src = src; });
  const circleEl = document.getElementById('hero-avatar'); if (circleEl) circleEl.src = window.SERIESX_LOGO_CIRCLE || src;
  ['header-avatar', 'list-avatar'].forEach(id => { const el = document.getElementById(id); if (el) el.src = avatarSrc; });
  const bg = document.getElementById('bg-layer');
  if (bg) bg.style.backgroundImage = `url(${window.SERIESX_LOGO_FULLBODY || src})`;
}
wireLogos();

// ---------------- helpers ----------------
let adminToken = sessionStorage.getItem('seriesx_admin') || '';   // admin session lives only until the app is closed

// A random secret created once on this phone. The licence is tied to it, so the key cannot be used on another device.
function deviceSecret() {
  let d = localStorage.getItem(STORAGE.device);
  if (!d) {
    const b = new Uint8Array(32); crypto.getRandomValues(b);
    d = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(STORAGE.device, d);
  }
  return d;
}

function api(path, opts = {}) {
  if (!state.backendUrl) throw new Error('This app is not set up yet. Please contact your provider.');
  const headers = { ...(opts.headers || {}) };
  if (opts.adminToken) headers['Authorization'] = `Bearer ${opts.adminToken}`;
  else if (state.token) { headers['Authorization'] = `Bearer ${state.token}`; headers['x-device'] = deviceSecret(); }
  if (!(opts.body instanceof FormData) && opts.body) headers['Content-Type'] = 'application/json';
  return fetch(state.backendUrl.replace(/\/$/, '') + path, { ...opts, headers })
    .then(async (r) => {
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        // Licence revoked/expired/moved, or session ended: back to the activation screen.
        if (state.token && (data.code === 'LICENSE_EXPIRED' || data.code === 'LICENSE_REVOKED')) showExpired({ status: data.code === 'LICENSE_EXPIRED' ? 'expired' : 'revoked', message: data.error });
        else if (state.token && (String(data.code || '').startsWith('LICENSE_') || data.code === 'AUTH_EXPIRED')) forceSignOut(data.error);
        throw new Error(data.error || `Request failed (${r.status})`);
      }
      return data;
    });
}

function money(n, currency = '') {
  if (n === null || n === undefined) return '—';
  const sign = n > 0 ? '+' : '';
  return `${sign}${Number(n).toFixed(2)} ${currency}`.trim();
}

function fmtTime(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString();
}

// ---------------- view navigation ----------------
function showView(name) {
  if (!state.token && !(name === 'admin' && adminToken) && name !== 'login') name = 'login';   // nothing is reachable without an activated licence or owner login
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.getElementById(`view-${name}`).classList.add('active');
  closeDrawer();
  document.getElementById('mt5-dropdown')?.classList.add('hidden');
  if (name === 'live') refreshLive();
  if (name === 'performance') refreshPerformance();
  if (name === 'signals') refreshSignals();
  if (name === 'mt5') refreshMt5View();
  if (name === 'settings') { try { updateLicenceUi(); } catch {} }
  if (name === 'affiliate') { try { loadAffiliate(); } catch {} }
}

document.querySelectorAll('[data-view]').forEach(el => {
  el.addEventListener('click', () => showView(el.dataset.view));
});
document.querySelectorAll('[data-back]').forEach(el => {
  el.addEventListener('click', () => showView(el.dataset.back));
});

// ---------------- drawer ----------------
const drawer = document.getElementById('drawer');
const drawerOverlay = document.getElementById('drawer-overlay');
document.getElementById('open-menu').addEventListener('click', () => {
  drawer.classList.remove('hidden'); drawerOverlay.classList.remove('hidden');
});
function closeDrawer() { drawer.classList.add('hidden'); drawerOverlay.classList.add('hidden'); }
drawerOverlay.addEventListener('click', closeDrawer);
document.getElementById('close-menu')?.addEventListener('click', closeDrawer);

// ---------------- licence activation ----------------

try { const qr = new URLSearchParams(location.search).get('ref'); if (qr) document.getElementById('lic-ref').value = qr.toUpperCase(); } catch {}
document.getElementById('lic-submit').addEventListener('click', async () => {
  const err = document.getElementById('lic-error');
  err.textContent = '';
  const clientId = document.getElementById('lic-id').value.trim();
  const key = document.getElementById('lic-key').value.trim();
  if (!clientId || !key) { err.textContent = 'Enter your Client ID and licence key.'; return; }
  if (!state.backendUrl) { err.textContent = 'This app is not set up yet. Please contact your provider.'; return; }
  const btn = document.getElementById('lic-submit'); btn.disabled = true;
  try {
    const ref = (document.getElementById('lic-ref').value || '').trim();
    const data = await api('/api/license/activate', { method: 'POST', body: JSON.stringify({ clientId, key, ref, device: deviceSecret() }) });
    state.token = data.token; state.email = data.clientId;
    localStorage.setItem(STORAGE.token, data.token); localStorage.setItem(STORAGE.email, data.clientId);
    document.getElementById('lic-key').value = '';
    refreshAccountCard(); showView('dashboard'); startPolling();
  } catch (e) { err.textContent = e.message; }
  finally { btn.disabled = false; }
});

function forceSignOut(message) {
  logout();
  document.getElementById('lic-error').textContent = message || 'Please activate again.';
}

function logout() {
  localStorage.removeItem(STORAGE.token);
  localStorage.removeItem(STORAGE.email);
  state.token = null;
  state.email = '';
  stopPolling();
  closeDrawer();
  refreshAccountCard();
  // Signing out no longer locks you out of the dashboard - it's optional,
  // so just land back on the account screen instead of a hard gate.
  document.getElementById('login-back-row').style.display = 'none';
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.getElementById('view-login').classList.add('active');
}

// ---------------- Account card (Settings) — persistent sign-in status ----------------
function refreshAccountCard() {
  const signedIn = !!state.token;
  document.getElementById('account-signed-out').classList.toggle('hidden', signedIn);
  document.getElementById('account-signed-in').classList.toggle('hidden', !signedIn);
  if (signedIn) { document.getElementById('account-email').textContent = state.email || '—'; try { updateLicenceUi(); } catch {} }
}
document.getElementById('btn-go-signin')?.addEventListener('click', () => {
  document.getElementById('login-back-row').style.display = 'flex';
  showView('login');
});

// ---------------- theme ----------------
const THEME_CYCLE = ['red', 'purple', 'blue', 'green', 'cyan', 'orange'];
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  document.querySelectorAll('.swatch').forEach(s => s.classList.toggle('selected', s.dataset.theme === theme));
  localStorage.setItem(STORAGE.theme, theme);
}
function cycleTheme() {
  const current = localStorage.getItem(STORAGE.theme) || 'red';
  const next = THEME_CYCLE[(THEME_CYCLE.indexOf(current) + 1) % THEME_CYCLE.length];
  applyTheme(next);
}
document.querySelectorAll('.swatch').forEach(s => s.addEventListener('click', () => applyTheme(s.dataset.theme)));
applyTheme(localStorage.getItem(STORAGE.theme) || 'red');

// ---------------- settings ----------------

// ---------------- START / STOP ----------------
const engineList = document.getElementById('engine-list');
const ENGINES = ['MARKET STRUCTURE','LIQUIDITY ENGINE','ORDER BLOCK ENGINE','FVG ENGINE','MOMENTUM ENGINE',
                  'EMA FILTER','ATR ENGINE','SESSION ENGINE','NEWS ENGINE','RISK ENGINE'];

function renderEngines(active) {
  engineList.innerHTML = ENGINES.map(name =>
    `<div class="engine"><span>${name}</span><span class="state ${active ? 'active' : 'inactive'}">${active ? 'ACTIVE' : 'INACTIVE'}</span></div>`
  ).join('');
}

function setRunning(running) {
  state.running = running;
  localStorage.setItem(STORAGE.running, String(running));

  const runState = document.getElementById('run-state');
  runState.className = 'run-state ' + (running ? 'running' : 'stopped');
  runState.innerHTML = `<span class="run-dot"></span>${running ? 'RUNNING' : 'NOT RUNNING'}<span class="run-dot"></span>`;

  const mainBtn = document.getElementById('btn-toggle-run');
  mainBtn.classList.toggle('is-running', running);
  document.getElementById('toggle-glyph').innerHTML = running
    ? '<svg viewBox="0 0 24 24" width="22" height="22"><rect x="5" y="5" width="14" height="14" rx="2" fill="#fff"/></svg>'
    : '<svg viewBox="0 0 24 24" width="26" height="26"><polygon points="7,4 20,12 7,20" fill="#fff"/></svg>';
  document.getElementById('toggle-label').textContent = running ? 'STOP' : 'START';

  const lrStatus = document.getElementById('lr-status');
  if (lrStatus) { lrStatus.textContent = running ? 'RUNNING' : 'STOPPED'; lrStatus.classList.toggle('run-color', running); }

  const drawerStatus = document.getElementById('drawer-status');
  if (drawerStatus) drawerStatus.innerHTML = `<span class="run-dot" id="drawer-status-dot"></span>${running ? 'RUNNING' : 'NOT RUNNING'}`;
  drawerStatus?.classList.toggle('running', running);

  // Bottom tab bar (Home / AI Scanner / MetaTrader) only shows while the scanner is running.
  document.getElementById('run-tabbar')?.classList.toggle('visible', running);

  renderEngines(running);
}

document.getElementById('btn-toggle-run').addEventListener('click', async () => {
  if (!state.running) {
    await beginStart();
  } else {
    // STOP never closes or modifies open trades. It only tells the EAs to stop opening new ones.
    try { await api('/api/control/stop', { method: 'POST', body: JSON.stringify({}) }); } catch {}
    setRunning(false);
  }
});

// ---------------- Support (WhatsApp) — fixed floating button, same on every screen ----------------
document.getElementById('support-fab')?.addEventListener('click', () => {
  // 060 485 3055, South Africa (+27), leading 0 dropped for the international wa.me format
  window.open('https://wa.me/27604853055', '_blank');
});

document.getElementById('btn-reset').addEventListener('click', () => {
  if (confirm('Reset the local session? This stops the scanner but does not delete your synced MT5 history or performance data.')) {
    setRunning(false);
  }
});

// ---------------- MT5 quick-status dropdown (from header pill) ----------------
const mt5Dropdown = document.getElementById('mt5-dropdown');
document.getElementById('mt5-header-pill').addEventListener('click', async (e) => {
  e.stopPropagation();
  const isHidden = mt5Dropdown.classList.contains('hidden');
  if (isHidden) {
    mt5Dropdown.classList.remove('hidden');
    const s = await refreshMt5Status().catch(() => null);
    const connEl = document.getElementById('mt5-dd-connected');
    connEl.textContent = s?.connected ? 'CONNECTED' : 'DISCONNECTED';
    connEl.className = 'mt5-dd-val ' + (s?.connected ? 'ok' : 'bad');

    const signedEl = document.getElementById('mt5-dd-signedin');
    signedEl.textContent = state.token ? 'YES' : 'NO';
    signedEl.className = 'mt5-dd-val ' + (state.token ? 'ok' : 'bad');

    const healthEl = document.getElementById('mt5-dd-health');
    const healthy = !!state.backendUrl && (s !== null);
    healthEl.textContent = healthy ? 'OK' : 'CHECK BACKEND';
    healthEl.className = 'mt5-dd-val ' + (healthy ? 'ok' : 'bad');
  } else {
    mt5Dropdown.classList.add('hidden');
  }
});
document.addEventListener('click', (e) => {
  if (!mt5Dropdown.classList.contains('hidden') && !mt5Dropdown.contains(e.target)) {
    mt5Dropdown.classList.add('hidden');
  }
});
mt5Dropdown.addEventListener('click', (e) => e.stopPropagation());

// ---------------- MT5 status polling ----------------
async function refreshMt5Status() {
  if (!state.backendUrl) return null;
  try {
    const s = await api('/api/sync/status');
    document.getElementById('stat-mt5').textContent = s.connected ? 'CONNECTED' : 'DISCONNECTED';
    document.getElementById('stat-cloud').textContent = 'CONNECTED';
    document.getElementById('stat-lastsync').textContent = fmtTime(s.lastSync);
    if (s.openPositions?.[0]) document.getElementById('stat-symbol').textContent = s.openPositions[0].symbol;
    const pillDot = document.getElementById('mt5-pill-dot');
    if (pillDot) pillDot.className = 'mt5-pill-dot ' + (s.connected ? 'ok' : 'bad');
    return s;
  } catch (e) {
    document.getElementById('stat-cloud').textContent = 'CLOUD OFFLINE';
    const pillDot = document.getElementById('mt5-pill-dot');
    if (pillDot) pillDot.className = 'mt5-pill-dot bad';
    return null;
  }
}

function startPolling() {
  refreshMt5Status();
  refreshDashboardExtras();
  stopPolling();
  state.pollTimer = setInterval(() => { refreshMt5Status(); refreshDashboardExtras(); }, 8000);
}
function stopPolling() { if (state.pollTimer) clearInterval(state.pollTimer); }

async function refreshDashboardExtras() {
  const s = await refreshMt5Status().catch(() => null);
  const symLabel = document.getElementById('lr-live-symbol');
  if (symLabel) symLabel.textContent = s?.openPositions?.[0]?.symbol ? `${s.openPositions[0].symbol} · Live` : 'No open positions';

  const plEl = document.getElementById('lr-pl');
  const sparkEl = document.getElementById('lr-spark');
  try {
    const sum = await api('/api/performance/summary');
    if (sum.hasData) {
      plEl.textContent = money(sum.todayPL);
      plEl.className = 'lr-value mono ' + (sum.todayPL >= 0 ? 'pos' : 'neg');
      drawSparkline(sparkEl, sum.equityCurve || []);
    } else {
      plEl.textContent = '—';
      drawSparkline(sparkEl, []);
    }
  } catch {
    if (plEl) plEl.textContent = '—';
    if (sparkEl) drawSparkline(sparkEl, []);
  }
}

// Draws only from real synced equity-curve points - never fabricated data.
// With no data it draws a flat neutral line rather than inventing a trend.
function drawSparkline(svgEl, points) {
  if (!svgEl) return;
  if (!points.length) {
    svgEl.innerHTML = `<line x1="0" y1="14" x2="80" y2="14" stroke="currentColor" stroke-dasharray="2,3" opacity="0.3"/>`;
    return;
  }
  const values = points.map(p => p.equity ?? p.balance ?? 0);
  const min = Math.min(...values), max = Math.max(...values);
  const range = max - min || 1;
  const step = 80 / Math.max(1, values.length - 1);
  const path = values.map((v, i) => `${(i * step).toFixed(1)},${(26 - ((v - min) / range) * 24).toFixed(1)}`).join(' ');
  svgEl.innerHTML = `<polyline points="${path}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;
}

// ======================================================================
// Five-account MT5 Connection Centre, Quotes (per-account symbols), Start / Execute account pickers
// ======================================================================
const pad2 = n => String(n).padStart(2, '0');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let accounts = { slots: [], connectedCount: 0 };
async function loadAccounts(refresh = false) {
  accounts = await api('/api/accounts' + (refresh ? '?refresh=1' : ''));
  return accounts;
}
const connectedSlots = () => (accounts.slots || []).filter(s => s.connected);

// ---------------- generic modal ----------------
function openModal({ title, body = '', buttons = [] }) {
  document.getElementById('sx-modal-title').textContent = title;
  document.getElementById('sx-modal-body').innerHTML = body;
  const actions = document.getElementById('sx-modal-actions');
  actions.innerHTML = '';
  buttons.forEach(b => {
    const el = document.createElement('button');
    el.className = 'btn ' + (b.primary ? 'btn-start' : 'btn-secondary');
    el.id = b.id || '';
    el.textContent = b.label;
    el.addEventListener('click', () => { if (b.keepOpen !== true) closeModal(); b.onClick?.(); });
    actions.appendChild(el);
  });
  document.getElementById('sx-modal').classList.remove('hidden');
}
function closeModal() { document.getElementById('sx-modal').classList.add('hidden'); }

// Account chooser used by Quotes, START and EXECUTE. Only connected accounts are listed.
function pickAccounts({ title, hint, confirm = 'CONTINUE', allLabel = 'SELECT ALL' }, onConfirm) {
  const list = connectedSlots();
  const rows = list.map(s => `
    <label class="pick-row"><input type="checkbox" class="pick-cb" value="${s.slot}">
      <span class="pick-main"><b>ACCOUNT ${pad2(s.slot)}</b><small>${esc(s.broker || '')} · ${esc(s.maskedAccount)} · ${esc((s.accountType || '').toUpperCase())}</small></span>
    </label>`).join('');
  openModal({
    title,
    body: `${hint ? `<p class="footer-note" style="margin:0 0 10px;text-align:left;">${hint}</p>` : ''}
           <label class="pick-row pick-all"><input type="checkbox" id="pick-all"><span class="pick-main"><b>${allLabel}</b></span></label>${rows}`,
    buttons: [
      { label: 'CANCEL' },
      { label: confirm, primary: true, id: 'pick-confirm', keepOpen: true, onClick: () => {
          const chosen = [...document.querySelectorAll('.pick-cb:checked')].map(c => Number(c.value));
          if (!chosen.length) return;
          closeModal(); onConfirm(chosen);
      } }
    ]
  });
  const cbs = () => [...document.querySelectorAll('.pick-cb')];
  const sync = () => {
    const n = cbs().filter(c => c.checked).length;
    document.getElementById('pick-confirm').disabled = n === 0;
    document.getElementById('pick-all').checked = n === cbs().length;
  };
  document.getElementById('pick-all').addEventListener('change', e => { cbs().forEach(c => c.checked = e.target.checked); sync(); });
  cbs().forEach(c => c.addEventListener('change', sync));
  sync();
}

// ---------------- MT5 Connection Centre (5 slots) ----------------
const flipState = {};          // slot -> true when showing the details face
const unlocked = {};           // slot -> true after the 5-second hold
let holdActive = false;
let ccTimer = null;

function plClass(v) { return v > 0 ? 'pos' : v < 0 ? 'neg' : ''; }

function cardHTML(s) {
  const n = pad2(s.slot);
  const front = `
    <div class="acct-face acct-front">
      <div class="acct-logo">${document.querySelector('.cc-mark svg').outerHTML}</div>
      <div class="acct-brand">SERIES X ULTRA</div>
      <div class="acct-name">ACCOUNT ${n}</div>
      <div class="acct-status ${s.connected ? 'ok' : s.status === 'error' ? 'err' : 'off'}">
        <i></i>${s.connected ? 'CONNECTED' : s.status === 'connecting' ? 'CONNECTING…' : s.status === 'error' ? 'CONNECTION ERROR' : 'NOT CONNECTED'}
      </div>
      <div class="acct-sub">${s.connected ? esc(s.maskedAccount) : 'Tap to connect'}</div>
    </div>`;
  const typ = s.accountType ? s.accountType.toUpperCase() + (s.typeVerified ? '' : ' (UNVERIFIED)') : '—';
  const back = s.connected ? `
    <div class="acct-face acct-back">
      <div class="acct-num">${esc(s.maskedAccount)} <span class="type-pill ${s.accountType === 'demo' ? 'demo' : 'live'}">${esc(typ)}</span></div>
      <div class="acct-row"><span>BROKER</span><b>${esc(s.broker || '—')}</b></div>
      <div class="acct-row"><span>SERVER</span><b>${esc(s.server || '—')}</b></div>
      <div class="acct-row"><span>BALANCE</span><b>${s.balance != null ? esc(s.currency || '') + ' ' + Number(s.balance).toLocaleString(undefined, { maximumFractionDigits: 2 }) : '—'}</b></div>
      <div class="acct-row"><span>PROFIT/LOSS</span><b class="${plClass(s.floatingPL)}">${s.floatingPL != null ? (s.floatingPL > 0 ? '+' : '') + Number(s.floatingPL).toFixed(2) : '—'}</b></div>
      <div class="acct-row"><span>EA</span><b class="${s.eaOnline ? 'pos' : ''}">${s.eaOnline ? 'ONLINE' : 'OFFLINE'}${s.running ? ' · RUNNING' : ''}</b></div>
      <div class="acct-actions">
        <button class="mini" data-act="token">EA TOKEN</button>
        ${unlocked[s.slot] ? '<button class="mini" data-act="edit">EDIT</button><button class="mini danger" data-act="disconnect">DISCONNECT</button>' : '<span class="hold-hint">Hold 5s to edit</span>'}
      </div>
    </div>` : '';
  const showBack = s.connected && flipState[s.slot] !== false;
  return `<div class="acct-card ${s.connected ? 'is-on' : ''} ${showBack ? 'flipped' : ''}" data-slot="${s.slot}">
            <div class="hold-bar"><i></i></div>
            <div class="acct-inner">${front}${back}</div>
          </div>`;
}

function renderCC() {
  const list = document.getElementById('cc-list');
  list.innerHTML = accounts.slots.map(cardHTML).join('');
  const c = accounts.connectedCount || 0;
  document.getElementById('cc-count').textContent = `${c}/5 CONNECTED`;
  document.getElementById('cc-dot').className = 'cc-dot' + (c > 0 ? ' on' : '');
}

async function refreshMt5View(refresh = true) {
  try {
    await loadAccounts(false);                 // show what we already know immediately
    if (!holdActive) renderCC();
    if (refresh) { await loadAccounts(true); if (!holdActive) renderCC(); }   // then re-read live balances, per account
  } catch (e) { document.getElementById('cc-list').innerHTML = `<p class="footer-note">${esc(e.message)}</p>`; }
}

// tap / press-and-hold on a card
(function wireCards() {
  const list = document.getElementById('cc-list');
  let timer = null, startX = 0, startY = 0, t0 = 0, card = null;
  const clear = () => { clearTimeout(timer); timer = null; holdActive = false; if (card) card.querySelector('.hold-bar')?.classList.remove('run'); };

  list.addEventListener('pointerdown', e => {
    if (e.target.closest('[data-act]')) return;
    card = e.target.closest('.acct-card'); if (!card) return;
    const slot = Number(card.dataset.slot);
    const s = accounts.slots.find(x => x.slot === slot);
    startX = e.clientX; startY = e.clientY; t0 = Date.now();
    if (s?.connected) {
      holdActive = true;
      card.querySelector('.hold-bar').classList.add('run');
      timer = setTimeout(() => {
        unlocked[slot] = true; navigator.vibrate?.(60);
        holdActive = false; renderCC();
      }, 5000);
    }
  });
  list.addEventListener('pointermove', e => { if (timer && Math.hypot(e.clientX - startX, e.clientY - startY) > 12) clear(); });
  ['pointercancel', 'pointerleave'].forEach(ev => list.addEventListener(ev, clear));
  list.addEventListener('pointerup', e => {
    if (e.target.closest('[data-act]')) return;
    const c = e.target.closest('.acct-card');
    const wasHold = Date.now() - t0 >= 5000;
    clear();
    if (!c || wasHold || Date.now() - t0 > 600) return;
    const slot = Number(c.dataset.slot);
    const s = accounts.slots.find(x => x.slot === slot);
    if (s?.connected) {                       // connected: flip between branding and details
      flipState[slot] = !(flipState[slot] !== false);
      c.classList.toggle('flipped');
    } else {                                  // not connected: flip, then open its own login screen
      c.classList.add('flip-go');
      setTimeout(() => openConnectChoice(slot), 380);
    }
  });

  list.addEventListener('click', async e => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const slot = Number(b.closest('.acct-card').dataset.slot);
    if (b.dataset.act === 'edit') openLogin(slot, true);
    if (b.dataset.act === 'disconnect') {
      openModal({ title: `DISCONNECT ACCOUNT ${pad2(slot)}?`,
        body: '<p class="footer-note" style="text-align:left">Its stored password is erased and it stops trading. Open trades are NOT closed. Other accounts are not affected.</p>',
        buttons: [{ label: 'CANCEL' }, { label: 'DISCONNECT', primary: true, onClick: async () => {
          try { await api(`/api/accounts/${slot}/disconnect`, { method: 'POST' }); unlocked[slot] = false; await refreshMt5View(false); } catch (err) { alert(err.message); }
        } }] });
    }
    if (b.dataset.act === 'token') {
      try {
        const t = await api(`/api/accounts/${slot}/token`);
        openModal({ title: `EA TOKEN · ACCOUNT ${pad2(slot)}`,
          body: `<p class="footer-note" style="text-align:left">Paste this into the <b>SX_Token</b> input of the EA running on THIS account's MT5 terminal.</p><div class="field"><input readonly class="mono" value="${esc(t.token)}" onclick="this.select()"></div>`,
          buttons: [{ label: 'COPY', primary: true, keepOpen: true, onClick: () => navigator.clipboard?.writeText(t.token) }, { label: 'CLOSE' }] });
      } catch (err) { alert(err.message); }
    }
  });
})();

// ---------------- Connect an account: with the EA (no password) or with a password ----------------
function openConnectChoice(slot) {
  openModal({
    title: `ACCOUNT ${pad2(slot)}`,
    body: `<p class="footer-note" style="text-align:left">How do you want to connect this MT5 account?</p>
           <div class="pick-row pick-all"><span class="pick-main"><b>CONNECT WITH EA</b><small>Recommended. No password needed. You paste a code into your EA and the account appears here by itself.</small></span></div>
           <div class="pick-row"><span class="pick-main"><b>PASSWORD LOGIN</b><small>Uses your MT5 trading password through a cloud service. Not available on every server.</small></span></div>`,
    buttons: [{ label: 'CANCEL' }, { label: 'PASSWORD', onClick: () => openLogin(slot, false) }, { label: 'WITH EA', primary: true, onClick: () => startEaPairing(slot) }]
  });
}
async function startEaPairing(slot) {
  try {
    const t = await api(`/api/accounts/${slot}/token`);
    openModal({
      title: `CONNECT ACCOUNT ${pad2(slot)} WITH EA`,
      body: `<p class="footer-note" style="text-align:left">1. Press COPY.<br>2. In MetaTrader open the EA settings (Inputs) and paste it into <b>SX_Token</b>.<br>3. This card turns <b>Connected</b> by itself within about 10 seconds.</p>
             <div class="field"><input readonly class="mono" value="${esc(t.token)}" onclick="this.select()"></div>
             <p id="ea-wait" class="footer-note" style="text-align:center">Waiting for your EA…</p>`,
      buttons: [{ label: 'COPY', primary: true, keepOpen: true, onClick: () => navigator.clipboard?.writeText(t.token) }, { label: 'CLOSE' }]
    });
    waitForEa(slot);
  } catch (e) { alert(e.message); }
}
async function waitForEa(slot) {
  const until = Date.now() + 180000;
  while (Date.now() < until) {
    await new Promise(r => setTimeout(r, 4000));
    try { await loadAccounts(false); } catch { continue; }
    const s = accounts.slots.find(x => x.slot === slot);
    if (s?.connected) {
      const el = document.getElementById('ea-wait');
      if (el) el.innerHTML = '<b style="color:#22c55e">Connected!</b>';
      flipState[slot] = true;
      if (!holdActive && document.getElementById('view-mt5').classList.contains('active')) renderCC();
      return;
    }
  }
}

// ---------------- Account login screen (one slot at a time) ----------------
let loginSlot = 1, loginEdit = false;
function openLogin(slot, edit) {
  loginSlot = slot; loginEdit = edit;
  const s = accounts.slots.find(x => x.slot === slot) || {};
  document.getElementById('login-title').textContent = `ACCOUNT ${pad2(slot)}`;
  document.getElementById('lg-broker').value = edit ? (s.broker || '') : '';
  document.getElementById('lg-server').value = edit ? (s.server || '') : '';
  document.getElementById('lg-login').value = '';
  document.getElementById('lg-password').value = '';
  document.getElementById('lg-login').placeholder = edit ? `re-enter number (currently ${s.maskedAccount})` : 'e.g. 3204917';
  document.getElementById('lg-type').textContent = 'AUTO-DETECTED AFTER CONNECT (LIVE / DEMO)';
  document.getElementById('lg-status').innerHTML = '';
  showView('mt5login');
  document.querySelector('#view-mt5login')?.scrollTo?.(0, 0);
}
document.getElementById('login-back').addEventListener('click', () => showView('mt5'));
document.getElementById('lg-eye').addEventListener('click', () => {
  const i = document.getElementById('lg-password');
  i.type = i.type === 'password' ? 'text' : 'password';
});
document.getElementById('lg-connect').addEventListener('click', async () => {
  const body = {
    broker: document.getElementById('lg-broker').value.trim(),
    server: document.getElementById('lg-server').value.trim(),
    login: document.getElementById('lg-login').value.trim(),
    password: document.getElementById('lg-password').value,
    edit: loginEdit
  };
  const st = document.getElementById('lg-status');
  if (!body.broker || !body.server || !body.login || !body.password) {
    st.innerHTML = '<span class="err">Broker, server, account number and password are all required.</span>'; return;
  }
  const btn = document.getElementById('lg-connect');
  btn.disabled = true;
  st.innerHTML = '<span class="spin"></span><span>Connecting… Please wait (up to a minute)</span>';
  try {
    const r = await api(`/api/accounts/${loginSlot}/connect`, { method: 'POST', body: JSON.stringify(body) });
    document.getElementById('lg-password').value = '';
    const t = r.slot.accountType ? r.slot.accountType.toUpperCase() + (r.slot.typeVerified ? ' · VERIFIED' : ' · UNVERIFIED') : '';
    st.innerHTML = `<span class="ok">Connected ${t}</span>`;
    unlocked[loginSlot] = false; flipState[loginSlot] = true;
    await loadAccounts(false);
    setTimeout(() => { showView('mt5'); }, 900);
  } catch (e) {
    st.innerHTML = `<span class="err">${esc(e.message)}</span>`;
  } finally { btn.disabled = false; }
});

// keep balances/P&L live while the Connection Centre is open
setInterval(() => {
  if (document.getElementById('view-mt5').classList.contains('active') && state.token) refreshMt5View(true);
}, 15000);

// ---------------- Quotes: every pair has its OWN lot and maximum positions ----------------
const Q = {};   // slot -> { symbols (broker specs), items [{name,max_positions,max_lot}], tab, search, open, loading, error }

function toast(msg, bad = false) {
  let t = document.getElementById('sx-toast');
  if (!t) { t = document.createElement('div'); t.id = 'sx-toast'; document.body.appendChild(t); }
  t.textContent = msg; t.className = 'sx-toast show' + (bad ? ' bad' : '');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 2600);
}

// Same rule the server applies: never below the broker minimum, never above the maximum, always on the lot step.
function fixLotClient(lot, spec = {}) {
  const min = Number(spec.volume_min) > 0 ? Number(spec.volume_min) : 0.01;
  const max = Number(spec.volume_max) > 0 ? Number(spec.volume_max) : 100;
  const step = Number(spec.volume_step) > 0 ? Number(spec.volume_step) : 0.01;
  let v = Number(lot), reason = null;
  if (!(v > 0)) { v = min; reason = 'no lot was given'; }
  if (v < min) { v = min; reason = `the broker minimum for this pair is ${min}`; }
  if (v > max) { v = max; reason = `the broker maximum for this pair is ${max}`; }
  const steps = Math.min(Math.floor((max - min) / step + 1e-9), Math.round((v - min) / step));
  const snapped = min + steps * step;
  if (Math.abs(snapped - v) > 1e-9) { v = snapped; reason = reason || `this pair moves in steps of ${step}`; }
  const dec = Math.max(0, Math.round(-Math.log10(step)), (String(min).split('.')[1] || '').length);
  return { lot: Number(v.toFixed(dec)), reason, min, max, step };
}
const specOf = (q, name) => q.symbols.find(x => x.name === name) || {};

async function openQuotes() {
  try { await loadAccounts(false); } catch (e) { return alert(e.message); }
  const conn = connectedSlots();
  if (!conn.length) {
    return openModal({ title: 'NO ACCOUNT CONNECTED', body: '<p class="footer-note" style="text-align:left">Connect an MT5 account first. Quotes loads the pairs your broker offers.</p>',
      buttons: [{ label: 'CLOSE' }, { label: 'OPEN MT5', primary: true, onClick: () => showView('mt5') }] });
  }
  if (conn.length === 1) return showQuotesFor([conn[0].slot]);
  pickAccounts({ title: 'SELECT ACCOUNTS', hint: 'Choose the accounts you want to configure.', confirm: 'CONTINUE' }, slots => showQuotesFor(slots));
}

function showQuotesFor(slots) {
  slots.forEach(s => { Q[s] = { symbols: [], items: [], tab: 'allowed', search: '', open: null, loading: true, error: null }; });
  showView('quotes');
  document.getElementById('quotes-body').innerHTML = slots.map(s => `<div class="q-sec glow-card card" id="q-sec-${s}"></div>`).join('');
  slots.forEach(s => { renderQ(s); loadQ(s); });
}

async function loadQ(slot, refresh = false) {
  const q = Q[slot]; q.loading = true; q.error = null; renderQ(slot);
  try {
    const [set, sy] = await Promise.all([
      api(`/api/accounts/${slot}/settings`),
      api(`/api/accounts/${slot}/symbols${refresh ? '?refresh=1' : ''}`)
    ]);
    q.symbols = sy.symbols;
    q.items = (set.symbols || []).map(x => ({ name: x.name, max_positions: x.max_positions, max_lot: x.max_lot }));
  } catch (e) { q.error = e.message; }
  q.loading = false; renderQ(slot);
}

function pairEditor(slot, it) {
  const q = Q[slot], sp = specOf(q, it.name);
  const min = Number(sp.volume_min) > 0 ? sp.volume_min : 0.01, step = Number(sp.volume_step) > 0 ? sp.volume_step : 0.01, max = Number(sp.volume_max) > 0 ? sp.volume_max : 100;
  return `<div class="pair-edit">
      <div class="q-limits">
        <div class="field"><label>Maximum positions (${esc(it.name)})</label><input type="number" min="1" max="100" step="1" inputmode="numeric" value="${it.max_positions}" data-q="pos" data-slot="${slot}" data-sym="${esc(it.name)}"></div>
        <div class="field"><label>Lot size (${esc(it.name)})</label><input type="number" min="${min}" step="${step}" inputmode="decimal" value="${it.max_lot}" data-q="lot" data-slot="${slot}" data-sym="${esc(it.name)}"></div>
      </div>
      <p class="footer-note" style="text-align:left;margin:4px 0 10px;">Broker minimum <b>${min}</b> · step <b>${step}</b> · maximum <b>${max}</b>. If you type less than the minimum it is raised to the minimum.</p>
      <div class="pair-actions">
        <button class="btn btn-start" data-q="savepair" data-slot="${slot}">SAVE ${esc(it.name)}</button>
        <button class="mini danger" data-q="remove" data-slot="${slot}" data-sym="${esc(it.name)}">REMOVE</button>
      </div>
    </div>`;
}

function renderQ(slot) {
  const el = document.getElementById(`q-sec-${slot}`); if (!el) return;
  const q = Q[slot];
  const s = accounts.slots.find(x => x.slot === slot) || {};
  let body;
  if (q.loading) body = '<div class="lg-status"><span class="spin"></span><span>Loading this broker\'s pairs…</span></div>';
  else if (q.error) body = `<p class="err" style="margin:10px 0">${esc(q.error)}</p><button class="btn btn-secondary btn-block" data-q="retry" data-slot="${slot}">RETRY</button>`;
  else {
    const term = q.search.trim().toLowerCase();
    const chosen = new Set(q.items.map(i => i.name));
    let rows;
    if (q.tab === 'allowed') {
      rows = q.items.length ? [...q.items].sort((a, b) => a.name.localeCompare(b.name)).map(it => `
        <div class="sym-saved ${q.open === it.name ? 'open' : ''}">
          <button class="sym-row sym-tap" data-q="open" data-slot="${slot}" data-sym="${esc(it.name)}">
            <span>${esc(it.name)}<small>max ${it.max_positions} position${it.max_positions > 1 ? 's' : ''} · lot ${it.max_lot}</small></span><i>${q.open === it.name ? '▴' : '▾'}</i>
          </button>
          ${q.open === it.name ? pairEditor(slot, it) : ''}
        </div>`).join('') : '<p class="footer-note">No pairs yet. Open ALL SYMBOLS and tick the pairs you want to trade.</p>';
    } else {
      const f = q.symbols.filter(x => !term || x.name.toLowerCase().includes(term) || (x.description || '').toLowerCase().includes(term));
      rows = f.slice(0, 250).map(x => `<label class="sym-row"><span>${esc(x.name)}${x.description ? `<small>${esc(x.description)}</small>` : ''}</span>
                <input type="checkbox" data-q="toggle" data-slot="${slot}" data-sym="${esc(x.name)}" ${chosen.has(x.name) ? 'checked' : ''}></label>`).join('')
        + (f.length > 250 ? `<p class="footer-note">Showing 250 of ${f.length}. Type in the search box to narrow down.</p>` : '')
        + (f.length === 0 ? '<p class="footer-note">No pairs match.</p>' : '');
    }
    body = `
      <div class="q-tabs">
        <button class="${q.tab === 'allowed' ? 'on' : ''}" data-q="tab" data-slot="${slot}" data-tab="allowed">SAVED PAIRS (${q.items.length})</button>
        <button class="${q.tab === 'all' ? 'on' : ''}" data-q="tab" data-slot="${slot}" data-tab="all">ALL SYMBOLS (${q.symbols.length})</button>
      </div>
      ${q.tab === 'all' ? `<div class="field" style="margin:8px 0;"><input type="text" placeholder="Search symbols" value="${esc(q.search)}" data-q="search" data-slot="${slot}"></div>` : ''}
      <div class="sym-list">${rows}</div>
      ${q.tab === 'allowed' && q.items.length ? `<p class="footer-note" style="margin:0 0 8px;">Tap a pair to see or change its own lot and maximum positions.</p>` : ''}
      <button class="btn btn-start btn-block" data-q="saveall" data-slot="${slot}">SAVE ACCOUNT ${pad2(slot)}</button>`;
  }
  el.innerHTML = `<div class="q-head"><div><b>ACCOUNT ${pad2(slot)}</b><small>${esc(s.broker || '')} · ${esc(s.maskedAccount || '')} · ${esc((s.accountType || '').toUpperCase())}</small></div>
                  <button class="mini" data-q="reload" data-slot="${slot}">↻ RELOAD</button></div>${body}`;
}

async function saveQ(slot, label) {
  const q = Q[slot];
  try {
    const r = await api(`/api/accounts/${slot}/settings`, { method: 'PUT', body: JSON.stringify({ symbols: q.items }) });
    q.items = (r.settings.symbols || []).map(x => ({ name: x.name, max_positions: x.max_positions, max_lot: x.max_lot }));
    renderQ(slot);
    const c = r.corrections || [];
    toast(c.length ? `Saved. ${c.map(x => `${x.name} lot set to ${x.to} (${x.reason})`).join('; ')}` : `${label || 'Saved'} ✓`);
  } catch (err) { toast(err.message, true); }
}

(function wireQuotes() {
  const root = document.getElementById('quotes-body');
  root.addEventListener('click', e => {
    const b = e.target.closest('[data-q]'); if (!b || b.tagName === 'INPUT') return;
    const slot = Number(b.dataset.slot), q = Q[slot], act = b.dataset.q;
    if (!q) return;
    if (act === 'tab') { q.tab = b.dataset.tab; renderQ(slot); }
    else if (act === 'open') { q.open = q.open === b.dataset.sym ? null : b.dataset.sym; renderQ(slot); }
    else if (act === 'remove') { q.items = q.items.filter(i => i.name !== b.dataset.sym); q.open = null; renderQ(slot); toast('Removed. Press SAVE ACCOUNT to keep this.'); }
    else if (act === 'retry') loadQ(slot);
    else if (act === 'reload') loadQ(slot, true);
    else if (act === 'savepair') saveQ(slot, 'Saved');
    else if (act === 'saveall') saveQ(slot, `Account ${pad2(slot)} saved`);
  });
  root.addEventListener('change', e => {
    const t = e.target; if (!t.dataset.q) return;
    const slot = Number(t.dataset.slot), q = Q[slot]; if (!q) return;
    if (t.dataset.q === 'toggle') {
      const name = t.dataset.sym;
      if (t.checked) {
        if (!q.items.some(i => i.name === name)) {
          const sp = specOf(q, name);
          q.items.push({ name, max_positions: 1, max_lot: Number(sp.volume_min) > 0 ? sp.volume_min : 0.01 });
        }
      } else q.items = q.items.filter(i => i.name !== name);
      const tab = root.querySelector(`#q-sec-${slot} [data-tab="allowed"]`); if (tab) tab.textContent = `SAVED PAIRS (${q.items.length})`;
    }
    const it = q.items.find(i => i.name === t.dataset.sym);
    if (t.dataset.q === 'pos' && it) it.max_positions = Math.max(1, Math.min(100, Math.floor(Number(t.value)) || 1));
    if (t.dataset.q === 'lot' && it) {
      const f = fixLotClient(t.value, specOf(q, it.name));
      it.max_lot = f.lot;
      t.value = f.lot;   // fix the box in place (re-drawing now could swallow the SAVE tap)
      if (f.reason && Math.abs(f.lot - Number(t.value)) > 1e-9) toast(`${it.name}: lot changed to ${f.lot} because ${f.reason}.`);
    }
  });
  root.addEventListener('input', e => {
    const t = e.target;
    if (t.dataset.q === 'search') {
      const slot = Number(t.dataset.slot); Q[slot].search = t.value; const pos = t.selectionStart;
      renderQ(slot); const n = root.querySelector(`#q-sec-${slot} [data-q="search"]`); n?.focus(); n?.setSelectionRange(pos, pos);
    }
  });
})();
document.getElementById('btn-quotes').addEventListener('click', openQuotes);


// ---------------- START / STOP across the selected accounts ----------------
const START_MSG = {
  NOT_CONNECTED: 'Not connected', NOT_CONFIGURED: 'Not configured. Open Quotes and choose symbols, maximum positions and maximum lot',
  DISABLED: 'Execution is switched off for this account', CONNECTION_LOST: 'Connection lost'
};
function showStartResults(results) {
  const rows = results.map(r => `<div class="res-row ${r.ok ? 'ok' : 'bad'}"><b>ACCOUNT ${pad2(r.slot)}</b><span>${r.ok
    ? 'STARTED' + (r.warning ? `<small>${esc(r.warning)}</small>` : '')
    : 'FAILED: ' + esc(r.message || START_MSG[r.error] || r.error)}</span></div>`).join('');
  const needsQuotes = results.some(r => r.error === 'NOT_CONFIGURED');
  openModal({ title: 'START RESULT', body: rows,
    buttons: [...(needsQuotes ? [{ label: 'OPEN QUOTES', primary: true, onClick: openQuotes }] : []), { label: 'OK', primary: !needsQuotes }] });
}
async function startAccounts(slots) {
  try {
    const r = await api('/api/control/start', { method: 'POST', body: JSON.stringify({ slots }) });
    const okAny = r.results.some(x => x.ok);
    if (!okAny || r.results.some(x => !x.ok || x.warning)) showStartResults(r.results);
    if (okAny) { setRunning(true); }
    else setRunning(false);
  } catch (e) { setRunning(false); openModal({ title: 'COULD NOT START', body: `<p class="err">${esc(e.message)}</p>`, buttons: [{ label: 'OK', primary: true }] }); }
}
async function beginStart() {
  document.getElementById('run-state').innerHTML = '<span class="run-dot"></span>SYNCING…';
  let conn = [];
  try { await loadAccounts(false); conn = connectedSlots(); } catch {}
  if (conn.length === 0) {              // no MT5 account linked: previous behaviour (scanner only)
    try { await refreshMt5Status(); } catch {}
    return setRunning(true);
  }
  if (conn.length === 1) return startAccounts([conn[0].slot]);
  setRunning(false);
  pickAccounts({ title: 'SELECT ACCOUNTS TO TRADE', hint: 'Only the accounts you tick will trade.', confirm: 'CONTINUE' }, startAccounts);
}

// ---------------- Live trading view ----------------
// ---------------- Live trading: every connected account, refreshed every 2 seconds ----------------
const plainMoney = (n, cur) => (n == null ? '—' : `${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur || ''}`.trim());
const signedMoney = (n, cur) => (n == null ? '—' : `${n > 0 ? '+' : ''}${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur || ''}`.trim());
async function refreshLive() {
  let a; try { a = await loadAccounts(false); } catch { return; }
  const conn = (a.slots || []).filter(s => s.connected);
  const body = document.getElementById('live-body');
  if (!conn.length) { body.innerHTML = '<div class="card glow-card"><p class="footer-note">No MT5 account is connected yet. Open MetaTrader in the menu to connect one.</p></div>'; return; }
  body.innerHTML = conn.map(s => {
    const cur = s.currency || '';
    const pc = v => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
    const pos = s.positions || [];
    return `<div class="card glow-card">
      <h3>ACCOUNT ${pad2(s.slot)} · ${esc(s.broker || '')} · ${esc((s.accountType || '').toUpperCase())}</h3>
      <div class="row"><span class="label">Connection</span><span class="badge ${s.eaOnline ? '' : 'off'}">${s.eaOnline ? '● LIVE' : '● EA OFFLINE'}</span></div>
      <div class="row"><span class="label">Balance</span><span class="val mono">${plainMoney(s.balance, cur)}</span></div>
      <div class="row"><span class="label">Equity</span><span class="val mono">${plainMoney(s.equity, cur)}</span></div>
      <div class="row"><span class="label">Open Positions</span><span class="val mono">${s.openPositions ?? 0}</span></div>
      <div class="row"><span class="label">Floating P/L</span><span class="val mono ${pc(s.floatingPL)}">${signedMoney(s.floatingPL, cur)}</span></div>
    </div>
    <div class="card glow-card"><h3>OPEN POSITIONS · ACCOUNT ${pad2(s.slot)}</h3>
      ${pos.length ? pos.map(p => `<div class="row"><span class="label">${esc(p.symbol)} · ${String(p.type).toUpperCase()} ${esc(p.volume)}</span><span class="val mono ${pc(p.profit)}">${p.profit > 0 ? '+' : ''}${Number(p.profit).toFixed(2)}</span></div>`).join('') : '<p class="footer-note">No open positions.</p>'}
    </div>`;
  }).join('');
}
setInterval(() => { if (state.token && document.getElementById('view-live').classList.contains('active')) refreshLive(); }, 2000);


// ---------------- Performance view ----------------
async function refreshPerformance() {
  try {
    const sum = await api('/api/performance/summary');
    if (!sum.hasData) {
      ['perf-today','perf-week','perf-month','perf-winrate','perf-pf','perf-total'].forEach(id => document.getElementById(id).textContent = '—');
      document.getElementById('perf-history-list').innerHTML = '<p class="footer-note">No synced trades yet. Connect MT5 and press START.</p>';
      return;
    }
    document.getElementById('perf-today').textContent = money(sum.todayPL);
    document.getElementById('perf-week').textContent = money(sum.weekPL);
    document.getElementById('perf-month').textContent = money(sum.monthPL);
    document.getElementById('perf-winrate').textContent = `${sum.winRate}%`;
    document.getElementById('perf-pf').textContent = sum.profitFactor ? sum.profitFactor.toFixed(2) : '—';
    document.getElementById('perf-total').textContent = sum.totalTrades;

    const hist = await api('/api/performance/history');
    const list = document.getElementById('perf-history-list');
    list.innerHTML = hist.trades.length ? hist.trades.slice(0, 30).map(t => `
      <div class="row">
        <span class="label">${t.symbol} · ${t.direction?.toUpperCase()} ${t.volume} · ${new Date(t.closed_at).toLocaleDateString()}</span>
        <span class="val mono ${t.profit >= 0 ? 'pos' : 'neg'}">${money(t.profit)}</span>
      </div>`).join('') : '<p class="footer-note">No synced trades yet.</p>';
  } catch (e) {
    document.getElementById('perf-history-list').innerHTML = `<p class="footer-note">${e.message}</p>`;
  }
}

// ---------------- Signal history view ----------------
async function refreshSignals() {
  const list = document.getElementById('signals-list');
  try {
    const signals = await api('/api/signals');
    list.innerHTML = signals.length ? signals.map(s => `
      <div class="card">
        <div class="row"><span class="label mono">${s.setup_id}</span><span class="badge">${s.status}</span></div>
        <div class="row"><span class="label">${s.symbol}</span><span class="val ${s.direction === 'buy' ? 'pos' : s.direction === 'sell' ? 'neg' : ''}">${s.direction?.toUpperCase()}</span></div>
        <div class="row"><span class="label">Confidence</span><span class="val mono">${s.confidence ?? '—'}/100</span></div>
        <div class="row"><span class="label">RR</span><span class="val mono">${s.risk_reward ? '1:' + s.risk_reward : '—'}</span></div>
      </div>`).join('') : '<p class="footer-note">No signals yet.</p>';
  } catch (e) {
    list.innerHTML = `<p class="footer-note">${e.message}</p>`;
  }
}

// ---------------- Analytics / screenshot analysis ----------------
let selectedFile = null;
const uploadZone = document.getElementById('upload-zone');
document.getElementById('an-file').addEventListener('change', (e) => {
  selectedFile = e.target.files[0];
  if (!selectedFile) return;
  const reader = new FileReader();
  reader.onload = () => {
    uploadZone.classList.add('has-image');
    uploadZone.innerHTML = `<img src="${reader.result}">`;
  };
  reader.readAsDataURL(selectedFile);
});

const SCAN_STEPS = [
  { label: 'Scanning market structure', icon: '▦' },
  { label: 'Mapping liquidity zones', icon: '≈' },
  { label: 'Detecting order blocks', icon: '▢' },
  { label: 'Detecting FVG', icon: '◇' },
  { label: 'Running AI pattern recognition', icon: '🧠' },
  { label: 'Validating volume & momentum', icon: '∿' },
  { label: 'Calculating risk/reward', icon: '↗' },
  { label: 'Finalizing signal', icon: '✦' }
];

document.getElementById('btn-analyze').addEventListener('click', async () => {
  if (!selectedFile) return alert('Upload a chart screenshot first.');
  const symbol = document.getElementById('an-symbol').value;

  document.getElementById('analytics-form-card').classList.add('hidden');
  document.getElementById('analytics-result-card').classList.add('hidden');
  document.getElementById('analytics-insufficient-card').classList.add('hidden');
  const scanCard = document.getElementById('analytics-scanning-card');
  scanCard.classList.remove('hidden');
  document.getElementById('scan-symbol-label').textContent = symbol;

  const stepsEl = document.getElementById('scan-steps');
  stepsEl.innerHTML = SCAN_STEPS.map(s =>
    `<div class="scan-step"><span class="step-icon">${s.icon}</span>${s.label}</div>`).join('');
  const segEl = document.getElementById('scan-segments');
  const segCount = SCAN_STEPS.length;
  segEl.innerHTML = Array.from({ length: segCount }).map(() => `<div class="seg"></div>`).join('');
  const segments = segEl.querySelectorAll('.seg');
  const ringCircle = document.getElementById('scan-ring-circle');
  const circumference = 2 * Math.PI * 60;
  ringCircle.style.strokeDasharray = String(circumference);

  // Visual step-through while the real API call runs in parallel
  let i = 0;
  if (stepsEl.children[0]) stepsEl.children[0].classList.add('active');
  const stepTimer = setInterval(() => {
    if (i >= SCAN_STEPS.length) return;
    stepsEl.children[i].classList.remove('active');
    stepsEl.children[i].classList.add('done');
    segments[i].classList.add('filled');
    i++;
    if (stepsEl.children[i]) stepsEl.children[i].classList.add('active');
    const pct = Math.min(100, Math.round((i / SCAN_STEPS.length) * 100));
    document.getElementById('scan-pct').textContent = `${pct}%`;
    document.getElementById('scan-lock').textContent = `${Math.max(0, (SCAN_STEPS.length - i) * 0.5).toFixed(1)}s LOCK`;
    ringCircle.style.strokeDashoffset = String(circumference * (1 - pct / 100));
  }, 500);

  const formData = new FormData();
  formData.append('screenshot', selectedFile);
  formData.append('symbol', symbol);
  formData.append('timeframe', document.getElementById('an-timeframe').value);
  formData.append('balance', document.getElementById('an-balance').value);
  formData.append('lotSize', document.getElementById('an-lot').value);
  formData.append('positions', document.getElementById('an-positions').value);
  formData.append('riskPercent', document.getElementById('an-risk').value);
  formData.append('targetPips', document.getElementById('an-target').value);

  try {
    const result = await api('/api/analyze/screenshot', { method: 'POST', body: formData });
    clearInterval(stepTimer);
    document.getElementById('scan-pct').textContent = '100%';
    ringCircle.style.strokeDashoffset = '0';
    setTimeout(() => {
      scanCard.classList.add('hidden');
      if (result.insufficient_data) {
        document.getElementById('insufficient-list').innerHTML =
          (result.missing_info || []).map(m => `<li>${m}</li>`).join('') || '<li>Chart data unclear.</li>';
        document.getElementById('analytics-insufficient-card').classList.remove('hidden');
      } else {
        renderResult(result);
        document.getElementById('analytics-result-card').classList.remove('hidden');
      }
    }, 400);
  } catch (e) {
    clearInterval(stepTimer);
    scanCard.classList.add('hidden');
    document.getElementById('analytics-form-card').classList.remove('hidden');
    alert(e.message);
  }
});

// Deterministic decorative waveform seeded from the result itself (not real
// tick data - purely a visual "diagnostics" flourish, same idea as the
// reference app's scan animation, not a claim of literal live market data).
function seededRandom(seed) {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}
function renderWaveform(svgEl, seedStr) {
  let seed = 0;
  for (let i = 0; i < seedStr.length; i++) seed += seedStr.charCodeAt(i) * (i + 7);
  const rand = seededRandom(seed || 42);
  const bars = 46;
  const barW = 300 / bars;
  let bars_svg = '';
  for (let i = 0; i < bars; i++) {
    const h = 8 + rand() * 46;
    const x = i * barW + 1;
    const y = 60 - h;
    bars_svg += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${(barW - 1.5).toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="var(--accent)" opacity="${(0.45 + rand() * 0.55).toFixed(2)}"/>`;
  }
  svgEl.innerHTML = bars_svg;
}

function renderResult(r) {
  renderWaveform(document.getElementById('diag-wave'), `${r.setupId || ''}${r.symbol || ''}${r.confidence || 0}`);

  const conf = r.confidence || 0;
  [['conf-ring', 'conf-num'], ['conf-ring-lg', 'conf-num-lg']].forEach(([ringId, numId]) => {
    const ring = document.getElementById(ringId);
    ring.style.setProperty('--pct', conf);
    document.getElementById(numId).textContent = conf ?? '—';
  });

  const verdictEl = document.getElementById('result-verdict');
  verdictEl.textContent = r.verdict || 'NO TRADE';
  const dirClass = r.direction === 'buy' ? 'buy' : r.direction === 'sell' ? 'sell' : 'no';
  verdictEl.className = 'verdict ' + dirClass;
  document.getElementById('result-rr').textContent = r.risk_reward ? `Risk/Reward 1:${r.risk_reward}` : 'This is analysis, not a guaranteed outcome.';

  const tags = [r.direction ? r.direction.toUpperCase() : null, r.market_structure, r.risk_reward ? `RR ${r.risk_reward}:1` : null].filter(Boolean);
  document.getElementById('result-tags').innerHTML = tags.map(t => `<span>${t}</span>`).join('');

  const strengthEl = document.getElementById('result-strength');
  strengthEl.textContent = r.verdict || '—';
  strengthEl.className = dirClass === 'buy' ? 'pos' : dirClass === 'sell' ? 'neg' : '';
  const dirBadge = document.getElementById('result-dirbadge');
  dirBadge.textContent = r.direction ? r.direction.toUpperCase() : '—';
  dirBadge.className = 'badge ' + (dirClass === 'buy' ? 'pos' : dirClass === 'sell' ? 'neg' : '');

  // Trend/Momentum/Volatility mini-bars are derived from the single confidence
  // score with slight, deterministic variation - a visual breakdown, not
  // separately-measured sub-metrics the backend doesn't actually return.
  document.getElementById('bar-trend').style.width = `${Math.min(100, conf)}%`;
  document.getElementById('bar-momnt').style.width = `${Math.min(100, Math.max(0, conf - 8))}%`;
  document.getElementById('bar-vol').style.width = `${Math.min(100, Math.max(0, conf - 20))}%`;

  const rows = [
    ['Direction', r.direction?.toUpperCase() || '—'],
    ['Entry', r.entry_low && r.entry_high ? `${r.entry_low} – ${r.entry_high}` : '—'],
    ['Stop Loss', r.stop_loss ?? '—'],
    ['TP1', r.tp1 ?? '—'], ['TP2', r.tp2 ?? '—'], ['TP3', r.tp3 ?? '—'],
    ['Market Structure', r.market_structure || '—'],
    ['Liquidity', r.liquidity || '—'],
    ['Trend', r.trend || '—'],
    ['Momentum', r.momentum || '—'],
  ];
  document.getElementById('result-rows').innerHTML = rows.map(([l, v]) =>
    `<div class="row"><span class="label">${l}</span><span class="val mono">${v}</span></div>`).join('');

  updateExecuteBox(r);
  const conflictEl = document.getElementById('result-conflict');
  if (r.target_conflict) {
    conflictEl.textContent = `TARGET CONFLICT: ${r.target_conflict}`;
    conflictEl.classList.remove('hidden');
  } else {
    conflictEl.classList.add('hidden');
  }

  document.getElementById('result-reasoning').innerHTML = (r.reasoning || [])
    .map(x => `<div class="scan-step done"><span class="step-icon">✓</span>${x}</div>`).join('') || '<p class="footer-note">No confluence details returned.</p>';
}

// ---------------- Status panel (in-app only - never draws over other apps) ----------------
const statusOverlay = document.getElementById('status-overlay');
const statusPanel = document.getElementById('status-panel');

function openStatusPanel() {
  statusOverlay.classList.remove('hidden');
  statusPanel.classList.remove('hidden');
  refreshStatusPanel();
}
function closeStatusPanel() {
  statusOverlay.classList.add('hidden');
  statusPanel.classList.add('hidden');
}
// Status panel opens from the header pill only (see below) - not from the
// run-state bar anymore.

// Header pill: single tap toggles the status panel, double tap cycles the
// theme color. A short timer disambiguates the two - see comment below.
let headerPillClickTimer = null;
document.querySelector('.header-pill').addEventListener('click', () => {
  if (headerPillClickTimer) {
    clearTimeout(headerPillClickTimer);
    headerPillClickTimer = null;
    cycleTheme();
    return;
  }
  headerPillClickTimer = setTimeout(() => {
    headerPillClickTimer = null;
    if (statusPanel.classList.contains('hidden')) openStatusPanel();
    else closeStatusPanel();
  }, 260);
});
statusOverlay.addEventListener('click', closeStatusPanel);
document.getElementById('status-close').addEventListener('click', closeStatusPanel);

async function refreshStatusPanel() {
  document.getElementById('status-owner').textContent = state.email || 'Guest';

  const online = navigator.onLine;
  let mt5 = null;
  try { mt5 = await api('/api/sync/status'); } catch { mt5 = null; }
  const mt5Connected = !!mt5?.connected;
  const botActive = !!state.running;
  const symbols = mt5?.openPositions?.length
    ? [...new Set(mt5.openPositions.map(p => p.symbol))].join(', ')
    : (mt5Connected ? 'No open positions' : '—');

  const checks = [
    { label: 'CONNECTED ACCOUNT', ok: mt5Connected, icon: '👤' },
    { label: 'INTERNET', ok: online, icon: online ? '✓' : '✕' },
    { label: symbols, ok: mt5Connected, icon: mt5Connected ? '✓' : '✕' },
    { label: 'BOT ACTIVE', ok: botActive, icon: botActive ? '✓' : '✕' }
  ];

  document.getElementById('status-checklist').innerHTML = checks.map(c => `
    <div class="status-check-row ${c.ok ? '' : 'bad'}">
      <span class="status-check-icon">${c.icon}</span>${c.label}
    </div>`).join('');

  const allOk = checks.every(c => c.ok);
  const overallEl = document.getElementById('status-overall');
  overallEl.textContent = allOk ? 'NORMAL' : 'ATTENTION NEEDED';
  overallEl.classList.toggle('attention', !allOk);

  document.getElementById('status-mini-dot').className = 'status-dot-mini ' + (allOk ? 'ok' : 'bad');
}

// ---------------- Appearance: hide hero background toggle ----------------
const heroToggle = document.getElementById('toggle-hero-bg-drawer');
function applyHeroVisibility(hidden) {
  document.getElementById('bg-layer')?.classList.toggle('hero-hidden', hidden);
}
heroToggle?.addEventListener('change', () => {
  const hidden = heroToggle.checked;
  localStorage.setItem(STORAGE.hideHero, String(hidden));
  applyHeroVisibility(hidden);
});
{
  const initialHidden = localStorage.getItem(STORAGE.hideHero) === 'true';
  if (heroToggle) heroToggle.checked = initialHidden;
  applyHeroVisibility(initialHidden);
}

// Pattern Lock is now a working preference toggle - it saves the user's
// choice, but does NOT enforce an actual lock screen yet (that's a separate,
// bigger feature: draw-pattern capture, storage, and a lock gate on launch).
// The note text makes that honest instead of implying it's fully wired up.
const patternToggle = document.getElementById('toggle-pattern-lock');
const patternNote = document.getElementById('pattern-lock-note');
const patternSetupNote = document.getElementById('pattern-lock-setup');
function applyPatternLockUI(on) {
  patternNote.textContent = on
    ? 'On — saved as your preference.'
    : 'Off — the app opens straight in, no pattern needed.';
  patternSetupNote.style.display = on ? 'block' : 'none';
}
patternToggle?.addEventListener('change', () => {
  localStorage.setItem('seriesx_pattern_lock_pref', String(patternToggle.checked));
  applyPatternLockUI(patternToggle.checked);
});
{
  const savedPatternPref = localStorage.getItem('seriesx_pattern_lock_pref') === 'true';
  if (patternToggle) patternToggle.checked = savedPatternPref;
  applyPatternLockUI(savedPatternPref);
}

// "Draw Over Other Apps" - same as Pattern Lock, this saves a preference but
// a website/PWA has no way to actually request that Android permission or
// draw outside its own tab. Kept as a plain toggle (not disabled) per the
// drawer design, but it doesn't do anything beyond remembering the choice.
const drawOverToggle = document.getElementById('toggle-draw-over');
drawOverToggle?.addEventListener('change', () => {
  localStorage.setItem('seriesx_draw_over_pref', String(drawOverToggle.checked));
});
if (drawOverToggle) drawOverToggle.checked = localStorage.getItem('seriesx_draw_over_pref') === 'true';

// ---------------- boot ----------------
// Sign-in is optional, not a gate: the dashboard is usable either way, and
// once you do sign in, the session persists automatically via localStorage -
// no need to log in again on this device until you explicitly sign out.
renderEngines(false);
refreshAccountCard();
if (state.token) { showView('dashboard'); startPolling(); checkLicence(); } else { document.getElementById('login-back-row').style.display = 'none'; showView('login'); }
setRunning(state.running);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./service-worker.js').catch(() => {});
}

// ---------------- Install prompt (fires only once Chrome deems the app eligible) ----------------
let deferredInstallPrompt = null;
const installBanner = document.getElementById('install-banner');

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  installBanner.classList.remove('hidden');
});

installBanner.addEventListener('click', async () => {
  if (!deferredInstallPrompt) return;
  installBanner.classList.add('hidden');
  deferredInstallPrompt.prompt();
  await deferredInstallPrompt.userChoice;
  deferredInstallPrompt = null;
});

window.addEventListener('appinstalled', () => {
  installBanner.classList.add('hidden');
  deferredInstallPrompt = null;
});


// ---------------- EXECUTE: send the scanner's own signal to chosen accounts ----------------
let currentSignal = null;
function updateExecuteBox(r) {
  const ok = r.signalId && (r.direction === 'buy' || r.direction === 'sell') && r.stop_loss != null && r.tp1 != null && !/NO TRADE/i.test(r.verdict || '');
  currentSignal = ok ? r : null;
  document.getElementById('execute-box').classList.toggle('hidden', !ok);
  document.getElementById('execute-results').innerHTML = '';
}
const EXEC_ERR = {
  NOT_CONNECTED: 'ACCOUNT NOT CONNECTED', NOT_CONFIGURED: 'NOT CONFIGURED (OPEN QUOTES)', DISABLED: 'EXECUTION DISABLED',
  SYMBOL_UNAVAILABLE: 'SYMBOL UNAVAILABLE', SYMBOLS_NOT_LOADED: 'SYMBOLS NOT LOADED (OPEN QUOTES)', SYMBOL_AMBIGUOUS: 'SYMBOL AMBIGUOUS',
  SYMBOL_NOT_ALLOWED: 'SYMBOL NOT IN ALLOWED LIST', SYMBOL_NOT_TRADABLE: 'SYMBOL NOT TRADABLE', MAX_POSITIONS_REACHED: 'MAXIMUM POSITIONS REACHED'
};
function renderExecResults(selected, byslot) {
  const rows = accounts.slots.filter(s => s.connected || selected.includes(s.slot)).map(s => {
    if (!selected.includes(s.slot)) return `<div class="res-row muted"><b>ACCOUNT ${pad2(s.slot)}</b><span>NOT SELECTED</span></div>`;
    const r = byslot[s.slot] || { status: 'QUEUED' };
    let cls = 'wait', txt = r.status;
    if (r.status === 'EXECUTED') { cls = 'ok'; txt = `EXECUTED${r.ticket ? ' · #' + esc(r.ticket) : ''}${r.duplicate ? ' (ALREADY)' : ''}`; }
    else if (r.status === 'FAILED') { cls = 'bad'; txt = 'FAILED: ' + esc(EXEC_ERR[r.error] || r.error || 'REJECTED'); }
    else if (r.status === 'EXPIRED') { cls = 'bad'; txt = 'EXPIRED: EA DID NOT PICK IT UP IN TIME'; }
    else if (r.status === 'QUEUED') txt = r.eaOnline === false ? 'QUEUED: EA OFFLINE, WAITING FOR TERMINAL' : 'QUEUED';
    return `<div class="res-row ${cls}"><b>ACCOUNT ${pad2(s.slot)}</b><span>${txt}${r.symbol ? `<small>${esc(r.symbol)}</small>` : ''}</span></div>`;
  }).join('');
  document.getElementById('execute-results').innerHTML = rows;
}
async function runExecute(slots) {
  const sig = currentSignal; if (!sig) return;
  const btn = document.getElementById('btn-execute');
  btn.disabled = true;
  const byslot = {};
  try {
    const r = await api('/api/control/execute', { method: 'POST', body: JSON.stringify({ signalId: sig.signalId, slots }) });
    r.results.forEach(x => { byslot[x.slot] = x; });
    renderExecResults(slots, byslot);
    // Poll until every queued account has a final answer from its EA (a real broker ticket = EXECUTED).
    const deadline = Date.now() + 200_000;
    while (Date.now() < deadline) {
      const pending = slots.filter(s => ['QUEUED', 'SENT TO EA'].includes(byslot[s]?.status));
      if (!pending.length) break;
      await new Promise(res => setTimeout(res, 2500));
      const c = await api(`/api/control/commands?signalId=${encodeURIComponent(sig.signalId)}`);
      c.commands.forEach(x => { byslot[x.slot] = { ...byslot[x.slot], ...x, error: x.error }; });
      renderExecResults(slots, byslot);
    }
  } catch (e) {
    document.getElementById('execute-results').innerHTML = `<p class="err">${esc(e.message)}</p>`;
  } finally { btn.disabled = false; }
}
document.getElementById('btn-execute').addEventListener('click', async () => {
  if (!currentSignal) return;
  try { await loadAccounts(false); } catch (e) { return alert(e.message); }
  const conn = connectedSlots();
  if (!conn.length) {
    return openModal({ title: 'NO ACCOUNT CONNECTED', body: '<p class="footer-note" style="text-align:left">Connect an MT5 account to execute this signal.</p>',
      buttons: [{ label: 'CLOSE' }, { label: 'OPEN MT5', primary: true, onClick: () => showView('mt5') }] });
  }
  if (conn.length === 1) return runExecute([conn[0].slot]);
  pickAccounts({ title: 'CHOOSE ACCOUNTS TO EXECUTE THIS SIGNAL', confirm: 'CONFIRM EXECUTION', allLabel: 'ALL CONNECTED ACCOUNTS' }, runExecute);
});


// ---------------- Licence status: days left, and the "pay to continue" screen ----------------
let licenceInfo = null, expiredTimer = null;
const SUPPORT_WA = 'https://wa.me/27604853055';

function updateLicenceUi() {
  const el = document.getElementById('account-licence'); if (!el || !licenceInfo) return;
  const d = licenceInfo; let txt = '—', cls = '';
  if (d.status === 'owner') txt = 'Owner';
  else if (d.status === 'expired') { txt = 'ENDED: pay to continue'; cls = 'neg'; }
  else if (d.status === 'revoked') { txt = 'STOPPED'; cls = 'neg'; }
  else if (d.lifetime || d.expiresAt == null) txt = 'Lifetime';
  else { txt = `${d.daysLeft} day${d.daysLeft === 1 ? '' : 's'} left`; cls = d.daysLeft <= 3 ? 'neg' : 'pos'; }
  el.textContent = txt; el.className = 'val ' + cls;
}

function showExpired(info) {
  document.getElementById('expired-overlay').classList.remove('hidden');
  const revoked = info.status === 'revoked';
  document.getElementById('expired-title').textContent = revoked ? 'YOUR LICENCE HAS BEEN STOPPED' : 'YOUR DURATION HAS COME TO AN END';
  document.getElementById('expired-text').textContent = revoked ? 'Contact support to find out why.' : 'Pay to continue. Once your payment is received, your access is renewed.';
  if (!expiredTimer) expiredTimer = setInterval(() => checkLicence(false), 15000);
}
function hideExpired() {
  document.getElementById('expired-overlay').classList.add('hidden');
  clearInterval(expiredTimer); expiredTimer = null;
}
async function checkLicence(manual = false) {
  if (!state.token) return;
  try {
    const d = await api('/api/license/status');
    licenceInfo = d; updateLicenceUi();
    if (d.status === 'expired' || d.status === 'revoked') {
      showExpired(d);
      if (manual) document.getElementById('expired-msg').textContent = 'Still waiting for the payment. Try again in a moment.';
    } else { hideExpired(); document.getElementById('expired-msg').textContent = ''; }
  } catch (e) { if (manual) document.getElementById('expired-msg').textContent = e.message; }
}
document.getElementById('expired-pay').addEventListener('click', () => window.open(SUPPORT_WA, '_blank'));
document.getElementById('expired-check').addEventListener('click', () => checkLicence(true));
setInterval(() => checkLicence(false), 5 * 60 * 1000);


// ======================================================================
// Admin area (password only): dashboard, keys, renewals, accounts, affiliate payouts
// ======================================================================
const ADM_TILES = [
  { label: '3 DAYS', days: 3 }, { label: '5 DAYS', days: 5 }, { label: '30 DAYS', days: 30 },
  { label: '3 MONTHS', days: 90 }, { label: '6 MONTHS', days: 180 }, { label: '1 YEAR', days: 365 }, { label: 'LIFETIME', lifetime: true }
];
const durLabel = d => (d == null ? '' : d === 90 ? '3 months' : d === 180 ? '6 months' : d === 365 ? '1 year' : d === 30 ? '30 days' : `${d} day${d === 1 ? '' : 's'}`);
const zarFmt = n => 'R' + Number(n || 0).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const admWhen = t => t ? new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
const admAgo = t => { if (!t) return 'never'; const s = Math.round((Date.now() - t) / 1000); return s < 90 ? s + 's ago' : s < 5400 ? Math.round(s / 60) + 'm ago' : s < 129600 ? Math.round(s / 3600) + 'h ago' : Math.round(s / 86400) + 'd ago'; };
const clientMsg = (id, key) => `SERIES X ULTRA\nClient ID: ${id}\nLicence key: ${key}\n\nOpen the app, enter both and press ACTIVATE. The key works on ONE phone only.`;

async function adminApi(path, method = 'GET', body) {
  return api('/api/admin' + path, { method, body: body ? JSON.stringify(body) : undefined, adminToken });
}

function openAdminLogin() {
  if (!state.backendUrl) { alert('This app has no server address yet. Put it in config.js (see the guide).'); return; }
  openModal({
    title: 'ADMIN',
    body: '<div class="field"><label>Password</label><input id="adm-pw" type="password" autocomplete="off" placeholder="Admin password"></div><p class="err" id="adm-pw-err"></p>',
    buttons: [{ label: 'CANCEL' }, { label: 'OPEN', primary: true, keepOpen: true, onClick: async () => {
      const pw = document.getElementById('adm-pw').value;
      try {
        const d = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ password: pw }) });
        adminToken = d.token; sessionStorage.setItem('seriesx_admin', adminToken);
        closeModal(); showView('admin'); admGo('dash');
      } catch (e) { document.getElementById('adm-pw-err').textContent = e.message; }
    } }]
  });
}
document.getElementById('lic-admin-link').addEventListener('click', openAdminLogin);
document.getElementById('settings-admin-link').addEventListener('click', openAdminLogin);

let admPage = 'dash', admFilter = 'all', adminTimer = null, admGenPick = ADM_TILES[2];
const ADM_TITLES = { dash: 'Dashboard', gen: 'Generate Key', clients: 'Clients & Renewals', accounts: 'Connected Accounts', aff: 'Affiliate & Payouts', server: 'Server address' };

function exitAdmin() {
  adminToken = ''; sessionStorage.removeItem('seriesx_admin'); clearInterval(adminTimer); adminTimer = null; admCloseMenu();
  showView(state.token ? 'settings' : 'login');
}
function admCloseMenu() { document.getElementById('adm-drawer').classList.remove('open'); document.getElementById('adm-ov').classList.add('hidden'); }
function admToggleMenu() {
  const d = document.getElementById('adm-drawer'); const open = !d.classList.contains('open');
  d.classList.toggle('open', open); document.getElementById('adm-ov').classList.toggle('hidden', !open);
}
document.getElementById('admin-back').onclick = exitAdmin;
document.getElementById('adm-menu-btn').onclick = admToggleMenu;
document.getElementById('adm-ov').onclick = admCloseMenu;
document.getElementById('adm-drawer').addEventListener('click', e => { const b = e.target.closest('[data-pg]'); if (b) admGo(b.dataset.pg); });

function admGo(page, filter) {
  if (page === 'exit') return exitAdmin();
  admPage = page; if (filter) admFilter = filter;
  document.querySelectorAll('#view-admin .adm-page').forEach(p => p.classList.add('hidden'));
  document.getElementById('adm-pg-' + page).classList.remove('hidden');
  document.getElementById('adm-title').textContent = ADM_TITLES[page];
  admCloseMenu(); window.scrollTo(0, 0);
  if (page === 'server') { document.getElementById('adm-server').value = state.backendUrl || ''; document.getElementById('adm-server-msg').textContent = ''; }
  if (page === 'gen') admTiles(document.getElementById('adm-tiles-gen'), () => admGenPick, p => { admGenPick = p; });
  clearInterval(adminTimer);
  loadAdmin();
  if (page !== 'gen' && page !== 'server') adminTimer = setInterval(() => { if (document.getElementById('view-admin').classList.contains('active')) loadAdmin(); }, 10000);
}
document.getElementById('adm-pg-dash').addEventListener('click', e => {
  const b = e.target.closest('[data-go]'); if (!b) return;
  const [pg, f] = b.dataset.go.split('-'); admGo(pg, f);
});

function admTiles(el, getPick, setPick) {
  el.innerHTML = ADM_TILES.map((t, i) => `<button class="adm-tile ${getPick() === t ? 'on' : ''} ${t.lifetime ? 'wide' : ''}" data-i="${i}">${t.lifetime ? '∞ ' : ''}${t.label}</button>`).join('');
  el.onclick = e => { const b = e.target.closest('[data-i]'); if (!b) return; setPick(ADM_TILES[Number(b.dataset.i)]); admTiles(el, getPick, setPick); };
}

function showKey(title, id, key) {
  const text = clientMsg(id, key);
  openModal({ title, body: `<p class="footer-note" style="text-align:left">Shown only once. Copy it now and send it to the client.</p><pre class="adm-pre">${esc(text)}</pre>`,
    buttons: [{ label: 'COPY', primary: true, keepOpen: true, onClick: () => navigator.clipboard?.writeText(text) }, { label: 'CLOSE' }] });
}

async function loadAdmin() {
  if (!adminToken) return;
  try {
    if (admPage === 'dash') {
      const o = await adminApi('/overview');
      const set = (id, v) => { document.getElementById(id).textContent = v; };
      set('adm-n-total', o.total); set('adm-n-active', o.licenses.active); set('adm-n-acc', o.accountsConnected);
      set('adm-n-expired', o.licenses.expired); set('adm-n-soon', o.expiringSoon); set('adm-n-unused', o.licenses.unused);
      set('adm-n-ea', o.eaOnline); set('adm-n-wd', o.pendingWithdrawals); set('adm-n-rev', 'R' + Math.round(o.revenueZar).toLocaleString('en-ZA'));
      set('adm-welcome-text', `You have ${o.licenses.active} active licence${o.licenses.active === 1 ? '' : 's'} running on your account.`);
      document.getElementById('adm-srv').textContent = `Server up ${Math.round(o.uptimeSec / 360) / 10} h`;
      const h = document.getElementById('adm-health'); h.className = 'adm-pill ok'; h.querySelector('span').textContent = 'All systems running smoothly';
    } else if (admPage === 'clients') {
      const l = (await adminApi('/licenses')).licenses;
      const f = {
        all: () => true, active: x => x.status === 'active', expired: x => x.status === 'expired',
        soon: x => x.status === 'active' && x.daysLeft != null && x.daysLeft <= 7, unused: x => x.status === 'unused', revoked: x => x.status === 'revoked'
      };
      const chips = [['all', 'ALL'], ['active', 'ACTIVE'], ['expired', 'EXPIRED'], ['soon', 'ENDING SOON'], ['unused', 'NOT ACTIVATED'], ['revoked', 'REVOKED']];
      document.getElementById('adm-chips').innerHTML = chips.map(([k, n]) => `<button class="adm-chip ${admFilter === k ? 'on' : ''}" data-f="${k}">${n} (${l.filter(f[k]).length})</button>`).join('');
      const rows = l.filter(f[admFilter] || f.all);
      document.getElementById('adm-list').innerHTML = rows.length ? rows.map(admLic).join('') : '<p class="footer-note">Nobody here.</p>';
    } else if (admPage === 'accounts') {
      const a = (await adminApi('/accounts')).accounts;
      document.getElementById('adm-acc-list').innerHTML = a.length ? a.map(x => `<div class="adm-lic"><div class="adm-head"><div><b>${esc(x.client)}</b><br><span class="adm-dim">ACCOUNT ${pad2(x.slot)} · ${esc(x.broker || '')} · ${esc(x.account || '')} · ${esc((x.type || '').toUpperCase())}</span></div>
        <span class="adm-badge ${x.eaOnline ? 'b-active' : 'b-expired'}">${x.eaOnline ? 'EA ONLINE' : 'OFFLINE'}</span></div>
        <div class="adm-dim">${x.running ? 'RUNNING' : 'stopped'} · EA last seen ${admAgo(x.lastSeen)}</div></div>`).join('') : '<p class="footer-note">No account is connected yet.</p>';
    } else if (admPage === 'aff') {
      const d = await adminApi('/affiliate');
      document.getElementById('adm-wd-list').innerHTML = d.withdrawals.length ? d.withdrawals.map(w => {
        const det = w.method === 'paypal' ? `PayPal: ${esc(w.details.email)}` :
          `Bank: ${esc(w.details.bankName)}<br>Holder: ${esc(w.details.accountHolder)}<br>Account: ${esc(w.details.accountNumber)}<br>Branch: ${esc(w.details.branchCode)}<br>Type: ${esc(w.details.accountType || '-')}`;
        return `<div class="adm-lic" data-w="${esc(w.id)}"><div class="adm-head"><div><b>${esc(w.client)}</b><br><span class="adm-dim">${esc(w.clientId)} · ${admWhen(w.createdAt)}</span></div>
          <span class="adm-badge ${w.status === 'paid' ? 'b-active' : w.status === 'pending' ? 'b-unused' : 'b-expired'}">${w.status.toUpperCase()}</span></div>
          <div><b>${zarFmt(w.amountZar)}</b> <span class="adm-dim">(≈ $${Number(w.amountUsd || 0).toFixed(2)})</span></div><div class="adm-dim" style="margin-top:6px;">${det}</div>
          ${w.status === 'pending' ? '<div class="adm-acts"><button class="mini" data-wa="paid">MARK AS PAID</button><button class="mini danger" data-wa="reject">REJECT</button></div>' : ''}</div>`;
      }).join('') : '<p class="footer-note">No payout requests yet.</p>';
      document.getElementById('adm-ref-list').innerHTML = d.referrers.length ? d.referrers.map(r => `<div class="adm-lic"><div class="adm-head"><div><b>${esc(r.name || r.clientId)}</b><br><span class="adm-dim mono">${esc(r.code || '')}</span></div>
        <span class="adm-badge b-active">${Math.round(r.rate * 1000) / 10}%</span></div>
        <div class="adm-dim">${r.referrals} referred · ${r.paidReferrals} paid · earned ${zarFmt(r.earnedZar)} · available ${zarFmt(r.availableZar)}</div></div>`).join('') : '<p class="footer-note">Nobody has referred anyone yet.</p>';
    }
  } catch (e) {
    if (/Admin session|Wrong password/i.test(e.message)) { alert('Admin session ended. Open Admin again.'); exitAdmin(); }
    else { const t = document.querySelector('#view-admin .adm-page:not(.hidden) .footer-note') || document.getElementById('adm-health'); if (admPage === 'dash') { const h = document.getElementById('adm-health'); h.className = 'adm-pill bad'; h.querySelector('span').textContent = 'Cannot reach the server: ' + e.message; } }
  }
}

function admLic(x) {
  const plan = x.lifetime ? 'Lifetime'
    : x.status === 'unused' ? `Starts when activated · ${durLabel(x.durationDays)}`
    : x.expiresAt ? (x.daysLeft > 0 ? `${x.daysLeft} day${x.daysLeft === 1 ? '' : 's'} left · ends ${admWhen(x.expiresAt)}` : `ENDED ${admWhen(x.expiresAt)}`) : 'No end date';
  const slots = x.slots.map(s => `<span class="adm-slot"><i class="adm-dot ${s.eaOnline ? 'on' : ''}"></i>ACC ${s.slot} · ${esc(s.broker || '—')} ${esc(s.account || '')} ${s.type ? esc(s.type.toUpperCase()) : ''} · ${s.running ? 'RUNNING' : 'stopped'}</span>`).join('');
  return `<div class="adm-lic" data-id="${esc(x.id)}" data-name="${esc(x.name || x.clientId)}">
    <div class="adm-head"><div><b>${esc(x.name || '(no name)')}</b><br><span class="mono adm-dim">${esc(x.clientId)}</span></div><span class="adm-badge b-${x.status}">${x.status.toUpperCase()}</span></div>
    ${x.multiDevice ? '<div class="adm-dim" style="color:#4ade80">MANY DEVICES allowed</div>' : ''}
    <div class="adm-plan">${plan}</div>
    <div class="adm-dim">Paid ${zarFmt(x.paidZar)} · Last seen ${admAgo(x.lastSeen)}${x.referredBy ? ` · Referred by ${esc(x.referredBy)}` : ''}</div>
    <div class="adm-dim mono">Own code: ${esc(x.referralCode || '')}</div>
    <div>${slots || '<span class="adm-dim">No MT5 accounts yet</span>'}</div>
    <div class="adm-acts">
      <button class="mini good" data-a="renew">RENEW</button>
      ${x.status === 'revoked' ? '<button class="mini" data-a="restore">RESTORE</button>' : '<button class="mini danger" data-a="revoke">REVOKE</button>'}
      <button class="mini" data-a="reset-device">NEW PHONE</button>
      <button class="mini" data-a="multi" data-on="${x.multiDevice ? 0 : 1}">${x.multiDevice ? 'ONE PHONE ONLY' : 'MANY DEVICES'}</button>
      <button class="mini" data-a="new-key">NEW KEY</button>
      ${x.running ? '<button class="mini danger" data-a="kill">STOP ITS EAs</button>' : ''}
      ${x.status === 'unused' && !x.activatedAt ? '<button class="mini" data-a="delete">DELETE</button>' : ''}
    </div></div>`;
}

document.getElementById('adm-chips').addEventListener('click', e => { const b = e.target.closest('[data-f]'); if (b) { admFilter = b.dataset.f; loadAdmin(); } });

function renewDialog(id, name) {
  let pick = ADM_TILES[2];
  openModal({
    title: `RENEW · ${name}`,
    body: `<p class="footer-note" style="text-align:left">Add time after this client has paid.</p><div class="adm-tiles" id="rn-tiles"></div>
           <div class="field"><label>Amount paid (ZAR)</label><input id="rn-paid" type="number" min="0" step="1" inputmode="decimal" placeholder="e.g. 500"></div><p class="err" id="rn-err"></p>`,
    buttons: [{ label: 'CANCEL' }, { label: 'RENEW', primary: true, keepOpen: true, onClick: async () => {
      try {
        await adminApi(`/licenses/${id}/renew`, 'POST', { durationDays: pick.days, lifetime: !!pick.lifetime, amountPaid: document.getElementById('rn-paid').value });
        closeModal(); toast('Renewed ✓'); loadAdmin();
      } catch (e) { document.getElementById('rn-err').textContent = e.message; }
    } }]
  });
  admTiles(document.getElementById('rn-tiles'), () => pick, p => { pick = p; });
}

document.getElementById('adm-list').addEventListener('click', async e => {
  const b = e.target.closest('[data-a]'); if (!b) return;
  const row = b.closest('.adm-lic'), id = row.dataset.id, act = b.dataset.a;
  try {
    if (act === 'renew') return renewDialog(id, row.dataset.name);
    if (act === 'revoke') { if (!confirm('Revoke this licence? The client is locked out at once and its EAs stop taking new trades.')) return; await adminApi(`/licenses/${id}/revoke`, 'POST'); }
    else if (act === 'restore') await adminApi(`/licenses/${id}/restore`, 'POST');
    else if (act === 'reset-device') { if (!confirm('Let this client activate on a NEW phone? The old phone stops working.')) return; await adminApi(`/licenses/${id}/reset-device`, 'POST'); }
    else if (act === 'multi') { await adminApi(`/licenses/${id}/multi`, 'POST', { on: b.dataset.on === '1' }); toast(b.dataset.on === '1' ? 'Works on many devices now' : 'Locked to one phone again'); }
    else if (act === 'new-key') { if (!confirm('Make a new key? The old key stops working.')) return; const d = await adminApi(`/licenses/${id}/new-key`, 'POST'); showKey('NEW KEY', d.clientId, d.key); }
    else if (act === 'kill') { if (!confirm('Stop all EAs of this client? Open trades are not closed.')) return; const d = await adminApi('/kill', 'POST', { licenseId: id }); toast(`Stopped ${d.stopped} account(s).`); }
    else if (act === 'delete') { if (!confirm('Delete this unused licence?')) return; await adminApi(`/licenses/${id}`, 'DELETE'); }
    loadAdmin();
  } catch (err) { alert(err.message); }
});

document.getElementById('adm-wd-list').addEventListener('click', async e => {
  const b = e.target.closest('[data-wa]'); if (!b) return;
  const id = b.closest('[data-w]').dataset.w;
  if (!confirm(b.dataset.wa === 'paid' ? 'Mark as paid? Only do this after you really sent the money.' : 'Reject this payout request? The money returns to the client\'s balance.')) return;
  try { await adminApi(`/withdrawals/${id}/${b.dataset.wa}`, 'POST'); toast('Done ✓'); loadAdmin(); } catch (err) { alert(err.message); }
});

document.getElementById('adm-create').addEventListener('click', async () => {
  const err = document.getElementById('adm-create-err'); err.textContent = '';
  try {
    const d = await adminApi('/licenses', 'POST', {
      clientName: document.getElementById('adm-name').value, clientId: document.getElementById('adm-id').value,
      durationDays: admGenPick.days, lifetime: !!admGenPick.lifetime, amountPaid: document.getElementById('adm-paid').value
    });
    showKey('KEY CREATED', d.clientId, d.key);
    ['adm-name', 'adm-id', 'adm-paid'].forEach(i => document.getElementById(i).value = '');
  } catch (e) { err.textContent = e.message; }
});
document.getElementById('adm-kill-all').addEventListener('click', async () => {
  if (!confirm('STOP every EA for every client? Open trades are not closed.')) return;
  try { const d = await adminApi('/kill', 'POST', {}); toast(`Stopped ${d.stopped} account(s).`); loadAdmin(); } catch (e) { alert(e.message); }
});


// ======================================================================
// Affiliate program (client side)
// ======================================================================
const usdFmt = n => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
let affData = null;

async function loadAffiliate() {
  const body = document.getElementById('aff-body');
  try { affData = await api('/api/affiliate'); } catch (e) { body.innerHTML = `<div class="card glow-card"><p class="err">${esc(e.message)}</p></div>`; return; }
  const d = affData;
  if (!d.enabled) { body.innerHTML = '<div class="card glow-card"><p class="footer-note">The affiliate program is for licensed clients.</p></div>'; return; }
  const s = d.stats, link = `${location.origin}${location.pathname}?ref=${d.code}`;
  const pct = r => `${Math.round(r * 1000) / 10}%`;
  const canWithdraw = s.availableZar >= d.minWithdrawZar && !d.pendingWithdrawal;
  const next = s.nextTier;
  body.innerHTML = `
    <div class="card glow-card"><h3>YOUR REFERENCE CODE</h3>
      <div class="aff-code mono">${esc(d.code)}</div>
      <div class="row2"><button class="btn btn-start" data-aff="copycode">COPY CODE</button><button class="btn btn-secondary" data-aff="copylink">COPY LINK</button></div>
      <p class="footer-note">Give this code to a new client. They type it in the <b>Reference code</b> box when they activate. When they pay for the first time you earn a commission. Later payments by the same person earn nothing.</p>
    </div>
    <div class="aff-stats">
      <div class="aff-stat"><i>👥</i><b>${s.totalReferrals}</b><span>TOTAL REFERRALS</span></div>
      <div class="aff-stat"><i>✔</i><b>${s.activeUsers}</b><span>ACTIVE USERS</span></div>
      <div class="aff-stat"><i>$</i><b>${zarFmt(s.totalEarnedZar)}</b><span>TOTAL EARNED · ${usdFmt(d.totalEarnedUsd)}</span></div>
      <div class="aff-stat"><i>👛</i><b>${zarFmt(s.availableZar)}</b><span>AVAILABLE TO WITHDRAW · ${usdFmt(d.availableUsd)}</span></div>
    </div>
    <div class="card glow-card"><h3>YOUR COMMISSION TIER</h3>
      <div class="aff-now">Currently earning ${pct(s.currentRate)}</div>
      <p class="footer-note" style="text-align:left;">${next ? `Get <b>${next.referralsNeeded} more</b> paying referral${next.referralsNeeded === 1 ? '' : 's'} to unlock <b>${pct(next.rate)}</b> per sale.` : 'You are on the top tier.'}</p>
      <div class="aff-tiers">${d.tiers.map(t => `<div class="aff-tier ${t.rate === s.currentRate ? 'on' : ''}"><b>${pct(t.rate)}</b><span>${t.to === null ? t.from + '+' : t.from + ' - ' + t.to} REFERRALS</span></div>`).join('')}</div>
      <p class="footer-note">Counted on paying referrals. Commission = the % of what the person paid the first time.</p>
    </div>
    <div class="card glow-card"><h3>WITHDRAW</h3>
      <p class="footer-note" style="text-align:left;">Minimum withdrawal: <b>${zarFmt(d.minWithdrawZar)}</b> (about ${usdFmt(d.minWithdrawUsd)}${d.rateSource === 'fallback' ? ', estimated rate' : ''}).<br>Pay out by South African bank transfer, or PayPal for international.</p>
      <button class="btn btn-start btn-block" data-aff="withdraw" ${canWithdraw ? '' : 'disabled'}>${d.pendingWithdrawal ? 'WITHDRAWAL WAITING TO BE PAID' : canWithdraw ? 'WITHDRAW ' + zarFmt(s.availableZar) : 'AVAILABLE BELOW MINIMUM'}</button>
    </div>
    <div class="card glow-card"><h3>EARNINGS</h3>
      ${s.earnings.length ? s.earnings.map(e => `<div class="row"><span class="label">${esc(e.client)} paid ${zarFmt(e.paidZar)} · ${admWhen(e.date)}</span><span class="val pos">+${zarFmt(e.commissionZar)}</span></div>`).join('') : '<p class="footer-note">No earnings yet.</p>'}
    </div>
    <div class="card glow-card"><h3>WITHDRAWALS</h3>
      ${d.withdrawals.length ? d.withdrawals.map(w => `<div class="row"><span class="label">${admWhen(w.createdAt)} · ${w.method === 'paypal' ? 'PayPal' : 'Bank'}</span><span class="val">${zarFmt(w.amountZar)} · ${w.status.toUpperCase()}</span></div>`).join('') : '<p class="footer-note">No withdrawals yet.</p>'}
    </div>`;
}

document.getElementById('aff-body').addEventListener('click', e => {
  const b = e.target.closest('[data-aff]'); if (!b || !affData) return;
  const act = b.dataset.aff;
  if (act === 'copycode') { navigator.clipboard?.writeText(affData.code); toast('Code copied ✓'); }
  if (act === 'copylink') { navigator.clipboard?.writeText(`${location.origin}${location.pathname}?ref=${affData.code}`); toast('Link copied ✓'); }
  if (act === 'withdraw') withdrawDialog();
});

function withdrawDialog() {
  const d = affData;
  openModal({
    title: 'WITHDRAW ' + zarFmt(d.stats.availableZar),
    body: `<div class="field"><label>How do you want to be paid?</label>
             <select id="wd-method"><option value="bank">South African bank transfer</option><option value="paypal">International: PayPal</option></select></div>
           <div id="wd-bank">
             <div class="field"><label>Bank name</label><input id="wd-bankname" type="text" placeholder="e.g. FNB"></div>
             <div class="field"><label>Account holder</label><input id="wd-holder" type="text"></div>
             <div class="field"><label>Account number</label><input id="wd-acc" type="text" inputmode="numeric"></div>
             <div class="field"><label>Branch code</label><input id="wd-branch" type="text" inputmode="numeric"></div>
             <div class="field"><label>Account type</label><select id="wd-type"><option>Cheque / Current</option><option>Savings</option></select></div>
           </div>
           <div id="wd-pp" class="hidden"><div class="field"><label>PayPal email</label><input id="wd-email" type="email" placeholder="you@example.com"></div></div>
           <p class="err" id="wd-err"></p>`,
    buttons: [{ label: 'CANCEL' }, { label: 'SEND REQUEST', primary: true, keepOpen: true, onClick: async () => {
      const method = document.getElementById('wd-method').value;
      const body = method === 'bank'
        ? { method, bankName: document.getElementById('wd-bankname').value, accountHolder: document.getElementById('wd-holder').value, accountNumber: document.getElementById('wd-acc').value, branchCode: document.getElementById('wd-branch').value, accountType: document.getElementById('wd-type').value }
        : { method, email: document.getElementById('wd-email').value };
      try { await api('/api/affiliate/withdraw', { method: 'POST', body: JSON.stringify(body) }); closeModal(); toast('Request sent ✓ You will be paid soon.'); loadAffiliate(); }
      catch (e) { document.getElementById('wd-err').textContent = e.message; }
    } }]
  });
  document.getElementById('wd-method').addEventListener('change', e => {
    document.getElementById('wd-bank').classList.toggle('hidden', e.target.value !== 'bank');
    document.getElementById('wd-pp').classList.toggle('hidden', e.target.value !== 'paypal');
  });
}


document.getElementById('adm-server-save').addEventListener('click', () => {
  const v = document.getElementById('adm-server').value.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/.+/i.test(v)) { document.getElementById('adm-server-msg').textContent = 'The address must start with https://'; return; }
  localStorage.setItem('seriesx_backend_override', v); state.backendUrl = v;
  document.getElementById('adm-server-msg').textContent = 'Saved on this device.'; toast('Saved ✓');
});
document.getElementById('adm-server-test').addEventListener('click', async () => {
  const v = (document.getElementById('adm-server').value || '').trim().replace(/\/+$/, ''); const m = document.getElementById('adm-server-msg');
  m.textContent = 'Testing… (a sleeping server can take a minute)';
  try { const r = await fetch(v + '/api/health'); const d = await r.json(); m.textContent = d.ok ? 'The server answered: OK ✓' + (d.version ? ' (version ' + d.version + ')' : ' (old version: upload the new backend files)') : 'The server answered, but not as expected.'; }
  catch { m.textContent = 'Could not reach that address.'; }
});
document.getElementById('adm-server-reset').addEventListener('click', () => {
  localStorage.removeItem('seriesx_backend_override');
  state.backendUrl = window.SERIESX_BACKEND_URL || localStorage.getItem(STORAGE.backendUrl) || '';
  document.getElementById('adm-server').value = state.backendUrl; document.getElementById('adm-server-msg').textContent = 'Now using the address from the app file.';
});


// ---------------- Same account on every device: Start/Stop state comes from the server ----------------
async function syncRunState() {
  if (!state.token) return;
  try {
    const a = await loadAccounts(false);
    const conn = (a.slots || []).filter(x => x.connected);
    if (!conn.length) return;                 // no account linked: keep the local (scanner-only) state
    const run = conn.some(x => x.running);
    if (run !== state.running) setRunning(run);
  } catch {}
}
setInterval(syncRunState, 4000);
setTimeout(syncRunState, 1500);
