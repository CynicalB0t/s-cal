'use strict';
/* S_Cal: calendar + income tracker for a home facial business.
   Data lives in the user's own Google account:
   - events (incl. price/products/payment) in Google Calendar (private extended properties)
   - saved products, services, customers, settings in Google Drive's hidden app folder */

const CFG = window.APP_CONFIG || {};
const SCOPES = ['openid', 'email',
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/drive.appdata'].join(' ');
const CAL = 'https://www.googleapis.com/calendar/v3';
const DRIVE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UP = 'https://www.googleapis.com/upload/drive/v3';
const PAY_METHODS = ['Cash', 'PayNow', 'Card', 'Bank transfer', 'Other'];
const REMINDERS = [[-1, 'No reminder'], [0, 'At start time'], [15, '15 min before'], [30, '30 min before'],
  [60, '1 hour before'], [120, '2 hours before'], [1440, '1 day before']];
const WORK_COLOR = '3'; // Google Calendar "Grape"
const MARK = '\n\n— S_Cal —\n';
const HISTORY_START = new Date(2015, 0, 1);
const LIBS = {
  jspdf: 'https://cdn.jsdelivr.net/npm/jspdf@2.5.1/dist/jspdf.umd.min.js',
  autotable: 'https://cdn.jsdelivr.net/npm/jspdf-autotable@3.8.2/dist/jspdf.plugin.autotable.min.js',
  xlsx: 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js'
};

/* ---------- helpers ---------- */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v) => { const n = parseFloat(String(v ?? '').replace(/[^0-9.\-]/g, '')); return isFinite(n) ? n : 0; };
const money = (n) => 'S$' + (Number(n) || 0).toLocaleString('en-SG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const parseYmd = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const sameDay = (a, b) => ymd(a) === ymd(b);
const custKey = (name) => String(name || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 200);
const TZ = (Intl.DateTimeFormat().resolvedOptions().timeZone) || 'Asia/Singapore';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const fmtDate = (d) => d.toLocaleDateString('en-SG', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const fmtShort = (d) => d.toLocaleDateString('en-SG', { day: 'numeric', month: 'short' });
const fmtTime = (d) => hm(d);
function isoLocal(d) {
  const off = -d.getTimezoneOffset(), a = Math.abs(off);
  return `${ymd(d)}T${hm(d)}:00${off >= 0 ? '+' : '-'}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}
const store = {
  get(k, def) { try { const v = localStorage.getItem('gb_' + k); return v == null ? def : JSON.parse(v); } catch { return def; } },
  set(k, v) { try { localStorage.setItem('gb_' + k, JSON.stringify(v)); } catch { /* full */ } },
  del(k) { try { localStorage.removeItem('gb_' + k); } catch { /* ignore */ } }
};
let toastT;
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), ms);
}
class AuthPending extends Error {}
function handleErr(e) {
  if (e instanceof AuthPending || (e && e.shown)) return;
  console.error(e);
  const offline = navigator.onLine === false || e instanceof TypeError;
  toast(offline ? 'Can’t reach Google. Check your internet connection.' : 'Something went wrong: ' + (e.message || e), 4000);
}

/* ---------- Google sign-in (OAuth redirect flow, works in iPhone home-screen apps) ---------- */
const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, '');
const configured = () => CFG.clientId && !/PASTE/.test(CFG.clientId);

function startAuth(silent) {
  const state = Math.random().toString(36).slice(2) + Date.now().toString(36);
  store.set('state', state);
  const p = new URLSearchParams({
    client_id: CFG.clientId, redirect_uri: redirectUri(), response_type: 'token',
    scope: SCOPES, include_granted_scopes: 'true', state
  });
  const hint = store.get('email');
  if (hint) p.set('login_hint', hint);
  if (silent) { p.set('prompt', 'none'); store.set('silentTs', Date.now()); }
  else if (!hint) p.set('prompt', 'select_account');
  location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + p.toString();
}
function handleAuthReturn() {
  if (!location.hash || location.hash.length < 2) return null;
  const h = new URLSearchParams(location.hash.slice(1));
  if (!h.has('access_token') && !h.has('error')) return null;
  history.replaceState(null, '', redirectUri());
  const expected = store.get('state'); store.del('state');
  if (h.get('error')) return { error: h.get('error') };
  if (!expected || h.get('state') !== expected) return { error: 'state_mismatch' };
  store.set('token', { t: h.get('access_token'), exp: Date.now() + (Number(h.get('expires_in')) || 3600) * 1000 });
  return { ok: true };
}
const tokenValid = (margin = 60000) => { const t = store.get('token'); return t && t.exp - margin > Date.now() ? t.t : null; };
function reauth() {
  saveDraftIfOpen();
  const last = store.get('silentTs', 0);
  if (store.get('email') && Date.now() - last > 60000) startAuth(true);
  else showLogin('Please sign in again.');
}
async function api(url, opts = {}) {
  const tok = tokenValid(0);
  if (!tok) { reauth(); throw new AuthPending(); }
  const headers = { Authorization: 'Bearer ' + tok, ...(opts.headers || {}) };
  let body = opts.body;
  if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json); }
  const res = await fetch(url, { method: opts.method || 'GET', headers, body });
  if (res.status === 401) { store.del('token'); reauth(); throw new AuthPending(); }
  if (!res.ok) {
    let msg = 'Error ' + res.status;
    try { const j = await res.json(); msg = (j.error && (j.error.message || j.error)) || msg; } catch { /* ignore */ }
    const err = new Error(msg); err.status = res.status; throw err;
  }
  if (res.status === 204) return null;
  const ct = res.headers.get('content-type') || '';
  return ct.includes('json') ? res.json() : res.text();
}
function showLogin(msg = '') {
  $('#shell').hidden = true; $('#sheets').innerHTML = '';
  $('#login').hidden = false;
  $('#login-msg').textContent = msg;
  const btn = $('#login-btn');
  if (!configured()) {
    $('#login-msg').textContent = 'Setup not finished: the Google Client ID has not been added to config.js yet.';
    btn.disabled = true;
  }
  btn.onclick = () => startAuth(false);
}
async function signOut() {
  if (!confirm('Sign out of S_Cal?')) return;
  const t = store.get('token');
  if (t) { try { await fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(t.t), { method: 'POST' }); } catch { /* ignore */ } }
  ['token', 'email', 'settings', 'settingsFileId', 'cals', 'draft', 'silentTs', 'evc'].forEach(store.del);
  location.reload();
}

/* ---------- Settings (Google Drive hidden app folder) ---------- */
const defaultSettings = () => ({ products: [], services: [], customers: {}, visibleCals: null, workCal: null, reminder: 60 });
let S = Object.assign(defaultSettings(), store.get('settings', {}));
let settingsFileId = store.get('settingsFileId', null);
let saveT;

async function loadSettings() {
  const apply = (data) => {
    const obj = typeof data === 'string' ? JSON.parse(data || '{}') : (data || {});
    S = Object.assign(defaultSettings(), obj);
    store.set('settings', S);
  };
  if (settingsFileId) {   // fast path: one request using the remembered file id
    try { apply(await api(`${DRIVE}/files/${settingsFileId}?alt=media`)); return; }
    catch (e) { if (e.status !== 404) throw e; settingsFileId = null; store.del('settingsFileId'); }
  }
  const q = encodeURIComponent("name='settings.json'");
  const r = await api(`${DRIVE}/files?spaces=appDataFolder&q=${q}&fields=files(id)`);
  if (r.files && r.files.length) {
    settingsFileId = r.files[0].id; store.set('settingsFileId', settingsFileId);
    apply(await api(`${DRIVE}/files/${settingsFileId}?alt=media`));
  } else {
    settingsFileId = null;
    await saveSettingsNow();
  }
}
function saveSettings() {
  store.set('settings', S);
  clearTimeout(saveT);
  saveT = setTimeout(() => saveSettingsNow().catch(handleErr), 700);
}
async function saveSettingsNow() {
  const body = JSON.stringify(S);
  if (settingsFileId) {
    try {
      await api(`${DRIVE_UP}/files/${settingsFileId}?uploadType=media`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body });
      return;
    } catch (e) { if (e.status !== 404) throw e; settingsFileId = null; }
  }
  const b = 'gb' + Date.now();
  const mp = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
    JSON.stringify({ name: 'settings.json', parents: ['appDataFolder'] }) +
    `\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${b}--`;
  const r = await api(`${DRIVE_UP}/files?uploadType=multipart&fields=id`, { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body: mp });
  settingsFileId = r.id; store.set('settingsFileId', r.id);
}
function rememberItem(listName, name, price) {
  name = String(name || '').trim(); if (!name) return;
  const list = S[listName];
  const found = list.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (found) { if (price !== '' && price != null) found.lastPrice = num(price); }
  else list.push({ name, lastPrice: price !== '' && price != null ? num(price) : null });
  list.sort((a, b) => a.name.localeCompare(b.name));
}
function rememberCustomer(name, phone, visit) {
  const key = custKey(name); if (!key) return;
  const c = S.customers[key] || { name: name.trim(), phone: '', notes: '', lastVisit: null };
  c.name = name.trim();
  if (phone) c.phone = phone;
  if (visit && (!c.lastVisit || visit > c.lastVisit)) c.lastVisit = visit;
  S.customers[key] = c;
}

/* ---------- Calendars & events ---------- */
let cals = store.get('cals', []);
const monthCache = new Map();   // fresh events per month grid
const staleMonths = new Map();  // older copy, shown instantly while refreshing
const inflight = new Map();
let cacheGen = 0;

async function loadCalendars() {
  const r = await api(`${CAL}/users/me/calendarList?minAccessRole=reader&maxResults=250`);
  cals = (r.items || []).filter((c) => !c.deleted).map((c) => ({
    id: c.id, name: c.summaryOverride || c.summary, color: c.backgroundColor || '#b85c74',
    writable: ['owner', 'writer'].includes(c.accessRole), primary: !!c.primary, selected: !!c.selected
  })).sort((a, b) => (b.primary - a.primary) || a.name.localeCompare(b.name));
  store.set('cals', cals);
}
function applyCalDefaults() {
  let changed = false;
  if (!S.visibleCals) { S.visibleCals = cals.filter((c) => c.primary || c.selected).map((c) => c.id); changed = true; }
  if (!S.workCal || !cals.some((c) => c.id === S.workCal)) { S.workCal = (cals.find((c) => c.primary) || cals[0] || {}).id || 'primary'; changed = true; }
  if (changed) saveSettings();
}
const workCalId = () => S.workCal || 'primary';
const calById = (id) => cals.find((c) => c.id === id) || { id, name: 'Calendar', color: '#b85c74', writable: id === workCalId() };
const EV_FIELDS = '&fields=' + encodeURIComponent('nextPageToken,items(id,summary,description,location,start,end,colorId,recurringEventId,reminders,extendedProperties)');
const visibleCalIds = () => {
  const ids = (S.visibleCals || []).filter((id) => cals.some((c) => c.id === id));
  if (!ids.includes(workCalId())) ids.unshift(workCalId());
  return ids;
};

async function listEvents(calId, tMin, tMax, extra = '') {
  let out = [], pt = '';
  do {
    const u = `${CAL}/calendars/${encodeURIComponent(calId)}/events?singleEvents=true&orderBy=startTime&maxResults=2500` +
      `&timeMin=${encodeURIComponent(tMin.toISOString())}&timeMax=${encodeURIComponent(tMax.toISOString())}${extra}${EV_FIELDS}` +
      (pt ? '&pageToken=' + encodeURIComponent(pt) : '');
    const r = await api(u);
    out = out.concat(r.items || []);
    pt = r.nextPageToken;
  } while (pt);
  return out;
}
async function eventsForRange(start, end) {
  let fail = null;
  const lists = await Promise.all(visibleCalIds().map((id) =>
    listEvents(id, start, end).then((items) => items.map((e) => normEvent(e, id)))
      .catch((err) => {
        if (err instanceof AuthPending) throw err;
        // A calendar that was removed / unshared: skip it. Anything else (offline, server error): report it.
        if (err.status === 403 || err.status === 404 || err.status === 410) { console.warn(id, err); return []; }
        fail = err; return [];
      })));
  if (fail) throw fail;
  return lists.flat().sort((a, b) => a.start - b.start);
}
function normEvent(e, calId) {
  const allDay = !!(e.start && e.start.date);
  const start = allDay ? parseYmd(e.start.date) : new Date(e.start.dateTime);
  const end = allDay ? parseYmd(e.end.date) : new Date(e.end.dateTime);
  const desc = e.description || '';
  const i = desc.indexOf(MARK.trim());
  const notes = (i >= 0 ? desc.slice(0, i) : desc).trim();
  let reminder = S.reminder;
  if (e.reminders) {
    if (e.reminders.useDefault) reminder = 'default';
    else reminder = (e.reminders.overrides && e.reminders.overrides.length) ? e.reminders.overrides[0].minutes : -1;
  }
  return {
    raw: e, id: e.id, calId, title: e.summary || '(No title)', allDay, start, end,
    location: e.location || '', notes, reminder, work: decodeWork(e),
    recurring: !!e.recurringEventId, writable: calById(calId).writable
  };
}
function decodeWork(e) {
  const p = e.extendedProperties && e.extendedProperties.private;
  if (!p || p.gbWork !== '1') return null;
  let s = '';
  for (let i = 0; p['gbD' + i] !== undefined; i++) s += p['gbD' + i];
  try {
    const w = JSON.parse(s);
    return {
      customer: w.customer || '', phone: w.phone || '', payment: w.payment || '',
      services: Array.isArray(w.services) ? w.services : [],
      products: Array.isArray(w.products) ? w.products : []
    };
  } catch { return { customer: '', phone: '', payment: '', services: [], products: [] }; }
}
function encodeWork(w) {
  const props = { gbWork: '1', gbCust: custKey(w.customer), gbV: '1' };
  // Escape non-ASCII so 900 characters = 900 bytes (Google limits each value's size)
  const json = JSON.stringify(w).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  for (let i = 0, k = 0; i < json.length; i += 900, k++) props['gbD' + k] = json.slice(i, i + 900);
  return props;
}
function workTotals(w) {
  const svc = w.services.reduce((a, s) => a + num(s.price), 0);
  const prod = w.products.reduce((a, p) => a + num(p.price) * (p.qty === '' || p.qty == null ? 1 : num(p.qty)), 0);
  const units = w.products.reduce((a, p) => a + (p.qty === '' || p.qty == null ? 1 : num(p.qty)), 0);
  return { svc, prod, total: svc + prod, units };
}
function workSummary(w) {
  const t = workTotals(w), L = [];
  L.push('Customer: ' + w.customer + (w.phone ? ' (' + w.phone + ')' : ''));
  if (w.services.length) { L.push('Services:'); w.services.forEach((s) => L.push(`• ${s.name || 'Service'}: ${money(s.price)}`)); }
  if (w.products.length) {
    L.push('Products:');
    w.products.forEach((p) => { const q = p.qty === '' || p.qty == null ? 1 : num(p.qty); L.push(`• ${p.name || 'Product'} × ${q} @ ${money(p.price)} = ${money(q * num(p.price))}`); });
  }
  if (w.payment) L.push('Payment: ' + w.payment);
  L.push('Total: ' + money(t.total));
  return L.join('\n');
}
function invalidateCache() {
  monthCache.forEach((v, k) => staleMonths.set(k, v));
  monthCache.clear(); inflight.clear(); cacheGen++;
  workHist = null;
  if (rep.data) { rep.data = null; rep.auto = true; }
}


/* ================= Apple Calendar style UI ================= */
const CLIENT_COLOR = '#c2185b';
const HOUR_H = 68;
const IC = {
  chev: '<svg viewBox="0 0 12 20" class="chev"><path d="M10 2L2 10l8 8"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 4v16M4 12h16"/></svg>',
  list: '<svg viewBox="0 0 24 24"><path d="M8 6h13M8 12h13M8 18h13"/><circle cx="3.5" cy="6" r="1.2"/><circle cx="3.5" cy="12" r="1.2"/><circle cx="3.5" cy="18" r="1.2"/></svg>',
  person: '<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 21c1-4 4.5-6 8-6s7 2 8 6"/></svg>',
  chart: '<svg viewBox="0 0 24 24"><path d="M5 20V11M11 20V5M17 20v-6"/></svg>',
  gear: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3.2"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/></svg>'
};
const DOW1 = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const GCOLORS = { 1: ['Lavender', '#7986cb'], 2: ['Sage', '#33b679'], 3: ['Grape', '#8e24aa'], 4: ['Flamingo', '#e67c73'],
  5: ['Banana', '#f6bf26'], 6: ['Tangerine', '#f4511e'], 7: ['Peacock', '#039be5'], 8: ['Graphite', '#616161'],
  9: ['Blueberry', '#3f51b5'], 10: ['Basil', '#0b8043'], 11: ['Tomato', '#d50000'] };
// The colour the person chose for this event ('' = default)
function chosenColor(ev) {
  const raw = ev.raw || {}, priv = (raw.extendedProperties && raw.extendedProperties.private) || {};
  const cid = raw.colorId;
  if (!cid || !GCOLORS[cid]) return '';
  if (ev.work && cid === WORK_COLOR && priv.gbCol !== WORK_COLOR) return ''; // default client colour
  return cid;
}
const defaultColor = (ev) => (ev.work ? CLIENT_COLOR : calById(ev.calId).color);
const evColor = (ev) => { const c = chosenColor(ev); return c ? GCOLORS[c][1] : defaultColor(ev); };
const longDate = (d) => `${DAYS[d.getDay()]}, ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;

/* ---------- shell ---------- */
let tab = 'calendar';
let calView = 'month';                     // year | month | day
let prevCalView = 'month';
let selDate = midnight(new Date());
let viewMonth = new Date(selDate.getFullYear(), selDate.getMonth(), 1);
let viewYear = selDate.getFullYear();
let renderSeq = 0;

function showApp() {
  $('#login').hidden = true; $('#shell').hidden = false;
  $$('.tabbar button').forEach((b) => b.onclick = () => {
    if (b.dataset.tab === 'calendar' && tab === 'calendar') { goToday(); return; }
    switchTab(b.dataset.tab);
  });
  $('#today-num').textContent = new Date().getDate();
}
function switchTab(t) {
  tab = t;
  $$('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  document.body.classList.toggle('grouped-bg', t !== 'calendar');
  window.scrollTo(0, 0);
  render();
}
function render() {
  const fn = { calendar: renderCalendar, customers: renderCustomers, reports: renderReports, settings: renderSettings }[tab];
  Promise.resolve(fn()).catch(handleErr);
}
function goToday() {
  selDate = midnight(new Date());
  viewMonth = new Date(selDate.getFullYear(), selDate.getMonth(), 1);
  viewYear = selDate.getFullYear();
  if (calView === 'year') calView = 'month';
  if (calView === 'schedule') { schedScrolled = false; schedFrom = null; schedMonths = 3; }
  dayScrolled = null;
  render();
}
function setNav(left = '', right = '', title = '') {
  $('#nav').innerHTML = `<div class="nav-l">${left}</div><div class="nav-t">${title}</div><div class="nav-r">${right}</div>`;
}
const backBtn = (label, id) => `<button class="nav-back" id="${id}">${IC.chev}<span>${esc(label)}</span></button>`;
const ICON_LABEL = { list: 'List view', plus: 'Add event' };
const iconBtn = (icon, id, on) => `<button class="nav-icon${on ? ' on' : ''}" id="${id}" aria-label="${ICON_LABEL[icon] || icon}">${IC[icon]}</button>`;
function bindNavAdd(opts) {
  const b = $('#nav-add'); if (b) b.onclick = () => openAddMenu(opts ? opts() : {});
  const l = $('#nav-list'); if (l) l.onclick = () => {
    if (calView === 'schedule') calView = prevCalView || 'month';
    else { prevCalView = calView; calView = 'schedule'; schedScrolled = false; schedFrom = null; schedMonths = 3; }
    window.scrollTo(0, 0); render();
  };
}
function onSwipe(el, cb) {
  let x0, y0, t0;
  el.addEventListener('touchstart', (e) => { const t = e.touches[0]; x0 = t.clientX; y0 = t.clientY; t0 = Date.now(); }, { passive: true });
  el.addEventListener('touchend', (e) => {
    if (x0 == null) return;
    const t = e.changedTouches[0], dx = t.clientX - x0, dy = t.clientY - y0; x0 = null;
    if (Date.now() - t0 > 800) return;
    // Only a clear, deliberate sideways swipe changes the date (never while scrolling up/down)
    const need = Math.max(110, window.innerWidth * 0.3);
    if (Math.abs(dx) > need && Math.abs(dy) < 45 && Math.abs(dx) > Math.abs(dy) * 3) cb(dx < 0 ? 'left' : 'right');
  }, { passive: true });
}
function openMenu(items, title) {
  const m = $('#menu');
  m.innerHTML = `<div class="menu"><div class="menu-group">${title ? `<div class="menu-title">${esc(title)}</div>` : ''}${items.map((it, i) => `<button data-i="${i}">${esc(it[0])}</button>`).join('')}</div>
    <div class="menu-group"><button class="cancel">Cancel</button></div></div>`;
  m.hidden = false;
  m.onclick = (e) => {
    const b = e.target.closest('button');
    if (e.target === m || (b && b.classList.contains('cancel'))) { m.hidden = true; return; }
    if (b) { m.hidden = true; items[+b.dataset.i][1](); }
  };
}
function openAddMenu(opts = {}) {
  openMenu([
    ['Client appointment', () => openEditor(null, { ...opts, work: true })],
    ['Personal event', () => openEditor(null, { ...opts, work: false })]
  ], 'New');
}

/* ---------- sheets (stacked full-screen pages) ---------- */
const sheets = [];
function pushSheet(html) {
  const el = document.createElement('div');
  el.className = 'sheet'; el.innerHTML = html;
  $('#sheets').appendChild(el); sheets.push(el);
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('open')));
  document.body.classList.add('noscroll');
  bindClose(el);
  return el;
}
function bindClose(el) { $$('[data-close]', el).forEach((b) => b.onclick = () => popSheet()); }
function popSheet() {
  const el = sheets.pop(); if (!el) return;
  if (editor && editor.el === el) { editor = null; store.del('draft'); }
  el.classList.remove('open'); setTimeout(() => el.remove(), 300);
  if (!sheets.length) document.body.classList.remove('noscroll');
}
function closeAllSheets() { while (sheets.length) popSheet(); }

/* ---------- events per month ---------- */
const gridRange = (y, m) => { const first = new Date(y, m, 1), gs = addDays(first, -first.getDay()); return [gs, addDays(gs, 42)]; };
function getMonthEvents(y, m) {
  const key = `${y}-${m}`;
  if (monthCache.has(key)) return Promise.resolve(monthCache.get(key));
  if (inflight.has(key)) return inflight.get(key);
  const gen = cacheGen, [gs, ge] = gridRange(y, m);
  const p = eventsForRange(gs, ge).then((evs) => {
    if (gen === cacheGen) { monthCache.set(key, evs); staleMonths.delete(key); inflight.delete(key); persistMonth(key, evs); }
    return evs;
  }, (e) => { if (gen === cacheGen) inflight.delete(key); throw e; });
  inflight.set(key, p);
  return p;
}
// Best data available right now without waiting: fresh, else stale, else saved on the phone.
const visKey = () => visibleCalIds().join('|');
function peekMonth(y, m) {
  const key = `${y}-${m}`;
  if (monthCache.has(key)) return monthCache.get(key);
  if (staleMonths.has(key)) return staleMonths.get(key);
  const saved = store.get('evc', {})[key];
  if (saved && saved.v === visKey()) {
    try {
      const evs = saved.items.map(([calId, raw]) => normEvent(raw, calId));
      staleMonths.set(key, evs); return evs;
    } catch { /* ignore bad cache */ }
  }
  return null;
}
function persistMonth(key, evs) {
  const all = store.get('evc', {});
  all[key] = { ts: Date.now(), v: visKey(), items: evs.map((e) => [e.calId, e.raw]) };
  Object.keys(all).sort((a, b) => all[b].ts - all[a].ts).slice(4).forEach((k) => delete all[k]);
  store.set('evc', all);
}
// After a save/delete, update the copies on screen straight away (the fresh fetch follows).
function applyLocal(removeId, raw, calId) {
  const nu = raw ? normEvent(raw, calId) : null;
  staleMonths.forEach((list, key) => {
    let out = list.filter((e) => e.id !== removeId && !(nu && e.id === nu.id));
    if (nu) {
      const [y, m] = key.split('-').map(Number), [gs, ge] = gridRange(y, m);
      if (nu.start < ge && (nu.end > gs || nu.start >= gs)) out = out.concat(nu).sort((a, b) => a.start - b.start);
    }
    staleMonths.set(key, out);
  });
}
const loadErrorHtml = '<div class="empty load-err">Couldn’t load your events.<br>Check your internet connection.<br><button class="btn-fill retry">Try again</button></div>';
function bindRetry() { $$('#view .retry').forEach((b) => b.onclick = () => { invalidateCache(); render(); }); }
function eventDays(ev) {
  const out = [];
  let d = midnight(ev.start);
  const last = ev.allDay ? addDays(ev.end, -1) : new Date(ev.end.getTime() - 1);
  for (let i = 0; d <= last && i < 62; i++, d = addDays(d, 1)) out.push(ymd(d));
  if (!out.length) out.push(ymd(ev.start));
  return out;
}
function byDayMap(evs) {
  const map = {};
  evs.forEach((ev) => eventDays(ev).forEach((d) => (map[d] = map[d] || []).push(ev)));
  Object.values(map).forEach((l) => l.sort((a, b) => (b.allDay - a.allDay) || (a.start - b.start)));
  return map;
}

/* ---------- calendar ---------- */
function renderCalendar() {
  if (calView === 'year') return renderYear();
  if (calView === 'month') return renderMonth();
  if (calView === 'schedule') return renderSchedule();
  return renderDay();
}

function renderYear() {
  const y = viewYear, today = new Date();
  setNav('', iconBtn('list', 'nav-list') + iconBtn('plus', 'nav-add'));
  bindNavAdd();
  const mini = (m) => {
    const first = new Date(y, m, 1), n = new Date(y, m + 1, 0).getDate();
    let cells = '';
    for (let i = 0; i < first.getDay(); i++) cells += '<span></span>';
    for (let d = 1; d <= n; d++) {
      const isToday = y === today.getFullYear() && m === today.getMonth() && d === today.getDate();
      cells += `<span class="${isToday ? 'today' : ''}">${d}</span>`;
    }
    const cur = y === today.getFullYear() && m === today.getMonth();
    return `<button class="mini" data-m="${m}"><div class="mini-name${cur ? ' red' : ''}">${MONTHS[m].slice(0, 3)}</div><div class="mini-grid">${cells}</div></button>`;
  };
  $('#view').innerHTML = `<div class="cal-page"><div class="large-title${y === today.getFullYear() ? ' red' : ''}">${y}</div>
    <div class="year-grid">${MONTHS.map((_, m) => mini(m)).join('')}</div></div>`;
  $$('.mini').forEach((b) => b.onclick = () => { viewMonth = new Date(y, +b.dataset.m, 1); calView = 'month'; window.scrollTo(0, 0); render(); });
  onSwipe($('#view .cal-page'), (dir) => { if (dir === 'left' || dir === 'up') viewYear++; else viewYear--; renderYear(); });
}

function dayCounts(list) {
  const evN = list.length;
  const cust = new Set(list.filter((e) => e.work).map((e) => custKey(e.work.customer) || e.id)).size;
  return { evN, cust };
}

async function renderMonth() {
  const seq = ++renderSeq;
  const y = viewMonth.getFullYear(), m = viewMonth.getMonth();
  setNav(backBtn(String(y), 'nav-year'), iconBtn('list', 'nav-list') + iconBtn('plus', 'nav-add'));
  $('#nav-year').onclick = () => { viewYear = y; calView = 'year'; render(); };
  bindNavAdd(() => ({ date: ymd(selDate) }));
  if (selDate.getMonth() !== m || selDate.getFullYear() !== y) {
    const now = new Date();
    selDate = (now.getFullYear() === y && now.getMonth() === m) ? midnight(now) : new Date(y, m, 1);
  }
  const shown = peekMonth(y, m), fresh = monthCache.has(`${y}-${m}`);
  let lastHtml = '';
  draw(shown || [], !shown);
  if (!fresh) {
    try {
      const evs = await getMonthEvents(y, m);
      if (seq === renderSeq && tab === 'calendar' && calView === 'month') draw(evs, false);
    } catch (e) {
      if (!shown && !(e instanceof AuthPending) && seq === renderSeq && tab === 'calendar' && calView === 'month') { draw([], false, true); e.shown = true; }
      throw e;
    }
  }
  function draw(evs, loading, failed) {
    const map = byDayMap(evs), today = ymd(new Date()), first = new Date(y, m, 1), n = new Date(y, m + 1, 0).getDate();
    const cur = y === new Date().getFullYear() && m === new Date().getMonth();
    const sel = ymd(selDate);
    let cells = '';
    for (let i = 0; i < first.getDay(); i++) cells += '<div class="mday empty"></div>';
    for (let d = 1; d <= n; d++) {
      const k = ymd(new Date(y, m, d)), list = map[k] || [];
      const { evN, cust } = dayCounts(list);
      const counts = evN ? `<span class="cnt">${evN}${evN >= 10 ? ' ev' : ` event${evN === 1 ? '' : 's'}`}</span>${cust ? `<span class="cnt cust">${cust} cust</span>` : ''}` : '';
      cells += `<button class="mday${k === today ? ' today' : ''}${k === sel ? ' sel' : ''}" data-d="${k}">
        <span class="n">${d}</span>${counts}</button>`;
    }
    const dayEvs = map[sel] || [];
    const { evN, cust } = dayCounts(dayEvs);
    const income = dayEvs.filter((e) => e.work).reduce((a, e) => a + workTotals(e.work).total, 0);
    const html = `<div class="cal-page">
      <div class="month-sticky"><div class="large-title${cur ? ' red' : ''}">${MONTHS[m]}</div>
      <div class="dow-row">${DOW1.map((d, i) => `<span class="${i === 0 || i === 6 ? 'wkend' : ''}">${d}</span>`).join('')}</div></div>
      <div class="month-grid" id="mgrid">${cells}</div>
      <div class="list-day-head"><span>${longDate(selDate)}</span>
        <span class="muted small">${evN ? `${evN} event${evN === 1 ? '' : 's'}` : ''}${cust ? ` · ${cust} customer${cust === 1 ? '' : 's'}` : ''}${income ? ` · ${money(income)}` : ''}</span></div>
      ${failed ? loadErrorHtml : loading ? '<div class="spinner"></div>' : listRows(dayEvs)}
      <div class="hint-line">Tap a selected day again to open it</div>
      </div>`;
    if (html === lastHtml) return; // nothing changed: avoid flicker
    lastHtml = html;
    $('#view').innerHTML = html;
    bindRetry();
    $$('.mday[data-d]').forEach((b) => b.onclick = () => {
      if (b.dataset.d === ymd(selDate)) { calView = 'day'; dayScrolled = null; window.scrollTo(0, 0); render(); return; }
      selDate = parseYmd(b.dataset.d); draw(evs, loading, failed);
    });
    bindListRows($('#view'), dayEvs);
    onSwipe($('#mgrid'), (dir) => {
      const step = (dir === 'left' || dir === 'up') ? 1 : -1;
      viewMonth = new Date(y, m + step, 1); render();
    });
  }
}

function listRows(evs) {
  if (!evs.length) return '<div class="empty">No events</div>';
  return `<div class="list-rows">${evs.map((ev, i) => {
    const time = ev.allDay ? '<span>all-day</span>' : `<span>${fmtTime(ev.start)}</span><span class="muted">${fmtTime(ev.end)}</span>`;
    const t = ev.work ? workTotals(ev.work) : null;
    const sub = ev.work ? [ev.work.services.map((s) => s.name).filter(Boolean).join(', '), ev.work.payment].filter(Boolean).join(' · ') : ev.location;
    return `<button class="lrow" data-i="${i}"><span class="ltime">${time}</span><span class="lbar" style="background:${esc(evColor(ev))}"></span>
      <span class="lbody"><span class="ltitle">${esc(ev.work ? (ev.work.customer || ev.title) : ev.title)}</span>${sub ? `<span class="lsub">${esc(sub)}</span>` : ''}</span>
      ${t ? `<span class="amount">${money(t.total)}</span>` : ''}</button>`;
  }).join('')}</div>`;
}
function bindListRows(root, evs) { $$('.lrow[data-i]', root).forEach((b) => b.onclick = () => openDetails(evs[+b.dataset.i])); }

/* ---------- Schedule (Google Calendar style list) ---------- */
let schedFrom = null, schedMonths = 3, schedScrolled = false, schedLoading = false;
async function renderSchedule() {
  const seq = ++renderSeq;
  const now = new Date();
  if (!schedFrom) schedFrom = new Date(now.getFullYear(), now.getMonth(), 1);
  setNav('', iconBtn('list', 'nav-list', true) + iconBtn('plus', 'nav-add'));
  bindNavAdd(() => ({ date: ymd(new Date()) }));
  const months = [];
  for (let i = 0; i < schedMonths; i++) months.push(new Date(schedFrom.getFullYear(), schedFrom.getMonth() + i, 1));
  const peeks = months.map((d) => peekMonth(d.getFullYear(), d.getMonth()));
  const allFresh = months.every((d) => monthCache.has(`${d.getFullYear()}-${d.getMonth()}`));
  if (peeks.every(Boolean)) drawSchedule(months, peeks, now);
  else if (!$('#view .sched')) $('#view').innerHTML = '<div class="cal-page"><div class="spinner"></div></div>';
  if (allFresh) return;
  let lists;
  try { lists = await Promise.all(months.map((d) => getMonthEvents(d.getFullYear(), d.getMonth()))); }
  catch (e) {
    if (!peeks.every(Boolean) && !(e instanceof AuthPending) && seq === renderSeq && tab === 'calendar' && calView === 'schedule') {
      $('#view').innerHTML = `<div class="cal-page">${loadErrorHtml}</div>`; bindRetry(); e.shown = true;
    }
    throw e;
  }
  if (seq !== renderSeq || tab !== 'calendar' || calView !== 'schedule') return;
  drawSchedule(months, lists, now);
}
let schedLastHtml = '';
function drawSchedule(months, lists, now) {
  const today = ymd(now), all = [];
  let html = `<div class="cal-page sched"><button class="sched-more top" id="s-earlier">Show earlier</button>`;
  months.forEach((md, i) => {
    const map = byDayMap(lists[i]);
    html += `<div class="smonth">${MONTHS[md.getMonth()]} ${md.getFullYear()}</div>`;
    const n = new Date(md.getFullYear(), md.getMonth() + 1, 0).getDate();
    let any = false;
    for (let d = 1; d <= n; d++) {
      const dt = new Date(md.getFullYear(), md.getMonth(), d), k = ymd(dt), evs = map[k] || [];
      const isToday = k === today;
      if (!evs.length && !isToday) continue;
      any = true;
      const cards = evs.length ? evs.map((ev) => {
        all.push(ev);
        const title = ev.work ? (ev.work.customer || ev.title) : ev.title;
        const time = ev.allDay ? 'All day' : `${fmtTime(ev.start)} – ${fmtTime(ev.end)}`;
        const extra = ev.work ? [ev.work.services.map((s) => s.name).filter(Boolean).join(', '), money(workTotals(ev.work).total)].filter(Boolean).join(' · ') : ev.location;
        return `<button class="scard" data-a="${all.length - 1}" style="--c:${esc(evColor(ev))}"><b>${esc(title)}</b><span>${esc(time)}${extra ? ' · ' + esc(extra) : ''}</span></button>`;
      }).join('') : '<div class="snone">Nothing planned today</div>';
      html += `<div class="sday${isToday ? ' today' : ''}"${isToday ? ' id="s-today"' : ''}>
        <button class="sdate" data-d="${k}"><span class="sdow">${DAYS[dt.getDay()].slice(0, 3)}</span><span class="snum">${d}</span></button>
        <div class="sevs">${cards}</div></div>`;
    }
    if (!any) html += '<div class="snone pad">No events</div>';
  });
  html += `<button class="sched-more" id="s-later">Show more</button></div>`;
  if (html === schedLastHtml && $('#view .sched')) return;
  schedLastHtml = html;
  const keepY = window.scrollY, prevH = document.body.scrollHeight;
  $('#view').innerHTML = html;
  $$('.scard').forEach((b) => b.onclick = () => openDetails(all[+b.dataset.a]));
  $$('.sdate').forEach((b) => b.onclick = () => { selDate = parseYmd(b.dataset.d); calView = 'day'; dayScrolled = null; window.scrollTo(0, 0); render(); });
  $('#s-later').onclick = () => { schedMonths += 2; render(); };
  $('#s-earlier').onclick = () => {
    schedFrom = new Date(schedFrom.getFullYear(), schedFrom.getMonth() - 2, 1); schedMonths += 2; schedKeepBottom = true; render();
  };
  if (!schedScrolled) {
    schedScrolled = true;
    const t = $('#s-today');
    if (t) window.scrollTo(0, t.getBoundingClientRect().top + window.scrollY - 110);
  } else if (schedKeepBottom) {
    schedKeepBottom = false;
    window.scrollTo(0, keepY + (document.body.scrollHeight - prevH));
  } else window.scrollTo(0, keepY);
}
let schedKeepBottom = false;

let dayScrolled = null;
async function renderDay() {
  const seq = ++renderSeq;
  const d = selDate, y = d.getFullYear(), m = d.getMonth();
  setNav(backBtn(MONTHS[m], 'nav-month'), iconBtn('list', 'nav-list') + iconBtn('plus', 'nav-add'));
  $('#nav-month').onclick = () => { viewMonth = new Date(y, m, 1); calView = 'month'; window.scrollTo(0, 0); render(); };
  bindNavAdd(() => ({ date: ymd(selDate) }));
  const shown = peekMonth(y, m), fresh = monthCache.has(`${y}-${m}`);
  let lastHtml = '';
  draw(shown || [], !shown);
  if (!fresh) {
    try {
      const evs = await getMonthEvents(y, m);
      if (seq === renderSeq && tab === 'calendar' && calView === 'day') draw(evs, false);
    } catch (e) {
      if (!shown && !(e instanceof AuthPending) && seq === renderSeq && tab === 'calendar' && calView === 'day') { draw([], false, true); e.shown = true; }
      throw e;
    }
  }
  function draw(evs, loading, failed) {
    const map = byDayMap(evs), today = ymd(new Date()), k = ymd(d);
    const ws = addDays(d, -d.getDay());
    const strip = [0, 1, 2, 3, 4, 5, 6].map((i) => {
      const x = addDays(ws, i), xk = ymd(x);
      return `<button class="wday${xk === today ? ' today' : ''}${xk === k ? ' sel' : ''}" data-d="${xk}"><span class="n">${x.getDate()}</span>${(map[xk] || []).length ? '<i></i>' : '<i class="none"></i>'}</button>`;
    }).join('');
    const dayEvs = map[k] || [];
    const income = dayEvs.filter((e) => e.work).reduce((a, e) => a + workTotals(e.work).total, 0);
    const html = `<div class="cal-page day-page">
      <div class="day-sticky">
        <div class="dow-row">${DOW1.map((x, i) => `<span class="${i === 0 || i === 6 ? 'wkend' : ''}">${x}</span>`).join('')}</div>
        <div class="week-strip" id="wstrip">${strip}</div>
        <div class="day-title">${longDate(d)}${income ? `<span class="amount">· ${money(income)}</span>` : ''}</div>
      </div>
      <div id="day-body">${failed ? loadErrorHtml : loading ? '<div class="spinner"></div>' : dayGrid(dayEvs, d)}</div>
    </div>`;
    if (html === lastHtml) return;
    lastHtml = html;
    $('#view').innerHTML = html;
    bindRetry();
    $$('.wday').forEach((b) => b.onclick = () => { selDate = parseYmd(b.dataset.d); dayScrolled = null; draw(evs, loading, failed); maybeRefetch(); });
    onSwipe($('#wstrip'), (dir) => { if (dir === 'left' || dir === 'right') shiftDay(dir === 'left' ? 7 : -7); });
    onSwipe($('#day-body'), (dir) => { if (dir === 'left' || dir === 'right') shiftDay(dir === 'left' ? 1 : -1); });
    bindGrid(dayEvs, d);
    if (!loading && dayScrolled !== k) {
      dayScrolled = k;
      const now = new Date();
      const first = dayEvs.filter((e) => !e.allDay && sameDay(e.start, d)).map((e) => e.start.getHours())[0];
      const h = k === today ? Math.max(0, now.getHours() - 1) : Math.min(8, first ?? 8);
      const grid = $('.tgrid'), sticky = $('.day-sticky');
      // Put the chosen hour just below the sticky header (header height varies with text size)
      if (grid) window.scrollTo(0, grid.getBoundingClientRect().top + window.scrollY + h * HOUR_H - (sticky ? sticky.getBoundingClientRect().bottom : 170) - 8);
    }
  }
  function maybeRefetch() { if (selDate.getMonth() !== m || selDate.getFullYear() !== y) render(); }
  function shiftDay(n) { selDate = addDays(selDate, n); dayScrolled = null; render(); }
}
function dayGrid(evs, d) {
  const allDay = evs.filter((e) => e.allDay);
  const timed = evs.filter((e) => !e.allDay);
  const ds = midnight(d).getTime(), de = addDays(d, 1).getTime();
  // overlap layout
  const items = timed.map((ev, idx) => {
    const s = Math.max(ev.start.getTime(), ds), e = Math.min(Math.max(ev.end.getTime(), s + 15 * 60000), de);
    return { ev, idx, s, e };
  }).sort((a, b) => a.s - b.s || b.e - a.e);
  let cluster = [], clusterEnd = 0;
  const flush = () => { const n = Math.max(1, ...cluster.map((c) => c.col + 1)); cluster.forEach((c) => (c.cols = n)); cluster = []; };
  const colEnds = [];
  items.forEach((it) => {
    if (it.s >= clusterEnd && cluster.length) { flush(); colEnds.length = 0; }
    let col = colEnds.findIndex((end) => end <= it.s);
    if (col < 0) { col = colEnds.length; colEnds.push(it.e); } else colEnds[col] = it.e;
    it.col = col; cluster.push(it); clusterEnd = Math.max(clusterEnd, it.e);
  });
  if (cluster.length) flush();
  let hours = '';
  for (let h = 0; h < 24; h++) hours += `<div class="hr" style="top:${h * HOUR_H}px"><span>${pad(h)}:00</span></div>`;
  const blocks = items.map((it) => {
    const top = (it.s - ds) / 3600000 * HOUR_H, h = Math.max(22, (it.e - it.s) / 3600000 * HOUR_H - 2);
    const ev = it.ev, c = evColor(ev), short = h < 48;
    const title = ev.work ? (ev.work.customer || ev.title) : ev.title;
    const extra = ev.work ? money(workTotals(ev.work).total) : (ev.location || '');
    return `<button class="tev${short ? ' short' : ''}" data-i="${it.idx}" style="top:${top}px;height:${h}px;left:calc(${it.col} * (100% / ${it.cols}));width:calc(100% / ${it.cols} - 2px);--c:${esc(c)}">
      <b>${esc(title)}</b>${short ? ` <span>${fmtTime(ev.start)}</span>` : `<span>${fmtTime(ev.start)} – ${fmtTime(ev.end)}</span>${extra ? `<span>${esc(extra)}</span>` : ''}`}</button>`;
  }).join('');
  let nowLine = '';
  if (ymd(d) === ymd(new Date())) {
    const now = new Date(), top = (now.getHours() + now.getMinutes() / 60) * HOUR_H;
    nowLine = `<div class="now" style="top:${top}px"><span>${fmtTime(now)}</span></div>`;
  }
  return `${allDay.length ? `<div class="allday"><span class="ad-label">all-day</span><div class="ad-list">${allDay.map((ev) =>
    `<button class="adev" data-a="${evs.indexOf(ev)}" style="--c:${esc(evColor(ev))}">${esc(ev.work ? ev.work.customer || ev.title : ev.title)}</button>`).join('')}</div></div>` : ''}
    <div class="tgrid" style="height:${24 * HOUR_H}px">${hours}<div class="tev-wrap" id="tevs">${blocks}</div>${nowLine}</div>`;
}
function bindGrid(evs, d) {
  const timed = evs.filter((e) => !e.allDay);
  $$('.tev').forEach((b) => b.onclick = (e) => { e.stopPropagation(); openDetails(timed[+b.dataset.i]); });
  $$('.adev').forEach((b) => b.onclick = () => openDetails(evs[+b.dataset.a]));
  const wrap = $('#tevs');
  if (wrap) wrap.onclick = (e) => {
    if (e.target !== wrap) return;
    const y = e.clientY - wrap.getBoundingClientRect().top;
    const mins = Math.max(0, Math.min(23 * 60 + 30, Math.floor(y / HOUR_H * 2) * 30));
    openAddMenu({ date: ymd(d), start: `${pad(Math.floor(mins / 60))}:${pad(mins % 60)}` });
  };
}

/* ---------- event details (tap an event) ---------- */
function reminderLabel(r) {
  if (r === 'default') return 'Google default';
  const f = REMINDERS.find(([v]) => v === Number(r));
  return f ? f[1] : 'None';
}
function openDetails(ev) {
  const cal = calById(ev.calId);
  let when;
  if (ev.allDay) {
    const last = addDays(ev.end, -1);
    when = sameDay(ev.start, last) ? `${longDate(ev.start)}<br>all-day` : `from ${longDate(ev.start)}<br>to ${longDate(last)}`;
  } else if (sameDay(ev.start, ev.end) || ev.end - midnight(ev.end) === 0) {
    when = `${longDate(ev.start)}<br>from ${fmtTime(ev.start)} to ${fmtTime(ev.end)}`;
  } else when = `from ${fmtTime(ev.start)} ${longDate(ev.start)}<br>to ${fmtTime(ev.end)} ${longDate(ev.end)}`;
  const w = ev.work;
  let client = '';
  if (w) {
    const t = workTotals(w);
    client = `<div class="group-label">CLIENT</div><div class="group">
      <div class="row"><span>Customer</span><span class="val">${esc(w.customer)}</span></div>
      ${w.phone ? `<a class="row" href="tel:${esc(w.phone.replace(/\s/g, ''))}"><span>Phone</span><span class="val red">${esc(w.phone)}</span></a>` : ''}
      ${w.services.map((s) => `<div class="row"><span>${esc(s.name || 'Service')}</span><span class="val">${money(s.price)}</span></div>`).join('')}
      ${w.products.map((p) => { const q = p.qty === '' || p.qty == null ? 1 : num(p.qty); return `<div class="row"><span>${esc(p.name || 'Product')} <span class="muted">× ${q}</span></span><span class="val">${money(q * num(p.price))}</span></div>`; }).join('')}
      <div class="row"><span>Payment</span><span class="val">${esc(w.payment || 'Not recorded')}</span></div>
      <div class="row"><b>Total</b><b class="val total">${money(t.total)}</b></div></div>`;
  }
  const el = pushSheet(`
    <div class="sheet-nav"><button class="nav-back" data-close>${IC.chev}<span>Back</span></button><span></span>
      ${ev.writable ? '<button class="nav-txt" id="d-edit">Edit</button>' : '<span></span>'}</div>
    <div class="sheet-body">
      <div class="ev-head"><h1>${esc(w ? (w.customer || ev.title) : ev.title)}</h1>
        ${w && ev.title !== autoTitle(w.customer) ? `<div class="muted">${esc(ev.title)}</div>` : ''}
        ${ev.location ? `<div class="muted">${esc(ev.location)}</div>` : ''}
        <div class="when">${when}</div>
        ${ev.recurring ? '<div class="muted small">Repeating event</div>' : ''}</div>
      ${client}
      <div class="group">
        <div class="row"><span>Calendar</span><span class="val"><i class="cdot" style="background:${esc(evColor(ev))}"></i>${esc(w ? 'Client appointments' : cal.name)}</span></div>
        <div class="row"><span>Alert</span><span class="val">${esc(reminderLabel(ev.reminder))}</span></div>
      </div>
      ${ev.notes ? `<div class="group"><div class="row col"><span class="muted small">Notes</span><div class="notes">${esc(ev.notes)}</div></div></div>` : ''}
      ${ev.writable ? '' : '<div class="foot-note">This calendar is view-only.</div>'}
      ${ev.writable ? '<div class="group"><button class="row center red" id="d-del">Delete Event</button></div>' : ''}
    </div>`);
  const ed = $('#d-edit', el); if (ed) ed.onclick = () => openEditor(ev);
  const del = $('#d-del', el); if (del) del.onclick = () => deleteEvent(ev).catch(handleErr);
}
async function deleteEvent(ev) {
  if (!confirm(`Delete “${ev.title}”?`)) return;
  await api(`${CAL}/calendars/${encodeURIComponent(ev.calId)}/events/${encodeURIComponent(ev.id)}`, { method: 'DELETE' });
  invalidateCache(); applyLocal(ev.id, null); closeAllSheets(); toast('Event deleted'); render();
}

/* ---------- event editor (iOS "New Event" sheet) ---------- */
let editor = null; // { ev, form, el }
function defaultStart(dateStr) {
  const now = new Date();
  if (dateStr === ymd(now) && now.getHours() < 23) return `${pad(now.getHours() + 1)}:00`;
  return '10:00';
}
function blankForm(opts = {}) {
  const day = opts.date || ymd(selDate);
  const st = opts.start || defaultStart(day);
  const [h, mi] = st.split(':').map(Number);
  const endM = Math.min(h * 60 + mi + 60, 23 * 60 + 59);
  return {
    work: !!opts.work, title: '', allDay: false, startDate: day, endDate: day, startTime: st,
    endTime: `${pad(Math.floor(endM / 60))}:${pad(endM % 60)}`,
    location: '', notes: '', reminder: S.reminder, calId: workCalId(),
    customer: opts.customer || '', phone: opts.phone || '',
    services: opts.work ? [{ name: '', price: '' }] : [], products: [], payment: '', color: ''
  };
}
function formFromEvent(ev) {
  const w = ev.work;
  const endIncl = ev.allDay ? addDays(ev.end, -1) : ev.end;
  return {
    work: !!w, title: w ? (ev.title === autoTitle(w.customer) ? '' : ev.title) : ev.title,
    allDay: ev.allDay, startDate: ymd(ev.start), endDate: ymd(endIncl < ev.start ? ev.start : endIncl),
    startTime: ev.allDay ? '10:00' : hm(ev.start), endTime: ev.allDay ? '11:00' : hm(ev.end),
    location: ev.location, notes: ev.notes, reminder: ev.reminder, calId: ev.calId,
    customer: w ? w.customer : '', phone: w ? w.phone : '',
    services: w ? w.services.map((s) => ({ ...s })) : [], products: w ? w.products.map((p) => ({ ...p })) : [],
    payment: w ? w.payment : '', color: chosenColor(ev)
  };
}
const autoTitle = (customer) => `Facial – ${customer}`.trim();

function openEditor(ev, opts) {
  const form = ev ? formFromEvent(ev) : blankForm(opts || {});
  const el = pushSheet('');
  el.classList.add('modal');
  editor = { ev: ev || null, form, el };
  drawEditor();
}
function drawEditor() {
  const { ev, form: f, el } = editor;
  const writable = cals.filter((c) => c.writable);
  const remOpts = REMINDERS.map(([v, l]) => `<option value="${v}"${String(f.reminder) === String(v) ? ' selected' : ''}>${l}</option>`).join('') +
    (f.reminder === 'default' ? '<option value="default" selected>Google default</option>' : '');
  const dl = (id, list) => `<datalist id="${id}">${list.map((x) => `<option value="${esc(x.name)}">`).join('')}</datalist>`;
  const custList = Object.values(S.customers).filter((c) => c && c.name).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const sw = (id, on) => `<span class="switch"><input type="checkbox" id="${id}" ${on ? 'checked' : ''}><i></i></span>`;
  el.innerHTML = `
    <div class="sheet-nav"><button class="nav-txt" id="ed-cancel">Cancel</button><b>${ev ? 'Edit Event' : (f.work ? 'New Appointment' : 'New Event')}</b>
      <button class="nav-txt bold" id="ed-save">${ev ? 'Done' : 'Add'}</button></div>
    <div class="sheet-body">
      ${ev && ev.recurring ? '<div class="foot-note">Repeating event: changes apply to this day only.</div>' : ''}
      <div class="group">
        <input class="row-input" id="f-title" value="${esc(f.title)}" placeholder="${f.work ? 'Title (optional)' : 'Title'}" autocomplete="off">
        <input class="row-input" id="f-loc" value="${esc(f.location)}" placeholder="Location" autocomplete="off">
      </div>
      <div class="group"><label class="row"><span>Client appointment</span>${sw('f-work', f.work)}</label></div>

      <div id="work-fields" ${f.work ? '' : 'hidden'}>
        <div class="group-label">CUSTOMER</div>
        <div class="group">
          <input class="row-input" id="f-customer" list="dl-cust" value="${esc(f.customer)}" placeholder="Customer name" autocomplete="off">
          <input class="row-input" id="f-phone" type="tel" value="${esc(f.phone)}" placeholder="Phone (optional)">
        </div>${dl('dl-cust', custList)}
        <div class="group-label">SERVICES</div>
        <div class="group"><div id="svc-lines"></div><button class="row add-row" id="add-svc"><span class="pc">+</span>add service</button></div>${dl('dl-svc', S.services)}
        <div class="group-label">PRODUCTS SOLD <span class="hint">qty × price each</span></div>
        <div class="group"><div id="prod-lines"></div><button class="row add-row" id="add-prod"><span class="pc">+</span>add product</button></div>${dl('dl-prod', S.products)}
        <div class="group-label">PAYMENT</div>
        <div class="group"><div class="seg" id="pay">${PAY_METHODS.map((p) => `<button class="${f.payment === p ? 'on' : ''}" data-p="${p}">${p}</button>`).join('')}</div></div>
        <div class="group"><div class="row"><b>Total</b><b class="val total" id="total">S$0.00</b></div></div>
      </div>

      <div class="group">
        <label class="row"><span>All-day</span>${sw('f-allday', f.allDay)}</label>
        <div class="row"><span>Starts</span><span class="dt"><input type="date" id="f-sdate" value="${f.startDate}"><input type="time" id="f-stime" value="${f.startTime}" ${f.allDay ? 'hidden' : ''}></span></div>
        <div class="row"><span>Ends</span><span class="dt"><input type="date" id="f-edate" value="${f.endDate}"><input type="time" id="f-etime" value="${f.endTime}" ${f.allDay ? 'hidden' : ''}></span></div>
      </div>
      <div class="group">
        ${!ev && !f.work && writable.length > 1 ? `<div class="row"><span>Calendar</span><select class="row-select" id="f-cal">${writable.map((c) => `<option value="${esc(c.id)}"${c.id === f.calId ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>` : ''}
        <div class="row"><span>Alert</span><select class="row-select" id="f-rem">${remOpts}</select></div>
      </div>
      <div class="group-label">COLOUR</div>
      <div class="group"><div class="swatches" id="f-color">
        <button class="sw def${!f.color ? ' on' : ''}" data-c="" style="--c:${f.work ? CLIENT_COLOR : esc(calById(f.calId).color)}" aria-label="Default"><span>Default</span></button>
        ${Object.entries(GCOLORS).map(([id, [nm, hex]]) => `<button class="sw${String(f.color) === id ? ' on' : ''}" data-c="${id}" style="--c:${hex}" aria-label="${nm}"><span>${nm}</span></button>`).join('')}
      </div></div>
      <div class="group"><textarea class="row-input notes-in" id="f-notes" placeholder="Notes">${esc(f.notes)}</textarea></div>
      ${ev ? '<div class="group"><button class="row center red" id="ed-del">Delete Event</button></div>' : ''}
    </div>`;
  drawLines();
  const bind = (id, key, evName = 'input', get = (x) => x.value) => {
    const x = $('#' + id, el); if (!x) return;
    x.addEventListener(evName, () => { f[key] = get(x); onFormChange(); });
  };
  bind('f-customer', 'customer'); bind('f-phone', 'phone'); bind('f-title', 'title');
  bind('f-loc', 'location'); bind('f-notes', 'notes'); bind('f-edate', 'endDate', 'change'); bind('f-etime', 'endTime', 'change');
  bind('f-rem', 'reminder', 'change', (x) => (x.value === 'default' ? 'default' : Number(x.value)));
  bind('f-cal', 'calId', 'change');
  const fcal = $('#f-cal', el);
  if (fcal) fcal.addEventListener('change', () => { const d = $('#f-color .sw.def', el); if (d) d.style.setProperty('--c', calById(f.calId).color); });
  $('#f-customer', el).addEventListener('change', () => {
    const c = S.customers[custKey(f.customer)];
    if (c && c.phone && !f.phone) { f.phone = c.phone; $('#f-phone', el).value = c.phone; onFormChange(); }
  });
  $('#f-sdate', el).addEventListener('change', (e) => {
    const old = parseYmd(f.startDate), nu = e.target.value; if (!nu) return;
    const span = Math.round((parseYmd(f.endDate) - old) / 864e5);
    f.startDate = nu; f.endDate = ymd(addDays(parseYmd(nu), Math.max(0, span)));
    $('#f-edate', el).value = f.endDate; onFormChange();
  });
  $('#f-stime', el).addEventListener('change', (e) => {
    const nu = e.target.value; if (!nu) return;
    const toMin = (s) => { const [a, b] = s.split(':').map(Number); return a * 60 + b; };
    const dur = Math.max(15, toMin(f.endTime) - toMin(f.startTime));
    f.startTime = nu;
    const end = toMin(nu) + dur;
    if (end < 24 * 60) { f.endTime = `${pad(Math.floor(end / 60))}:${pad(end % 60)}`; $('#f-etime', el).value = f.endTime; }
    onFormChange();
  });
  $('#f-work', el).addEventListener('change', (e) => {
    f.work = e.target.checked;
    if (f.work && !f.services.length) f.services.push({ name: '', price: '' });
    drawEditor(); onFormChange();
  });
  $('#f-allday', el).addEventListener('change', (e) => {
    f.allDay = e.target.checked; $('#f-stime', el).hidden = f.allDay; $('#f-etime', el).hidden = f.allDay; onFormChange();
  });
  $('#add-svc', el).onclick = () => { f.services.push({ name: '', price: '' }); drawLines(); onFormChange(); focusLast('#svc-lines', 2); };
  $('#add-prod', el).onclick = () => { f.products.push({ name: '', qty: 1, price: '' }); drawLines(); onFormChange(); focusLast('#prod-lines', 3); };
  $('#pay', el).onclick = (e) => {
    const b = e.target.closest('[data-p]'); if (!b) return;
    f.payment = f.payment === b.dataset.p ? '' : b.dataset.p;
    $$('#pay button', el).forEach((c) => c.classList.toggle('on', c.dataset.p === f.payment)); onFormChange();
  };
  $('#f-color', el).onclick = (e) => {
    const b = e.target.closest('[data-c]'); if (!b) return;
    f.color = b.dataset.c;
    $$('#f-color .sw', el).forEach((x) => x.classList.toggle('on', x === b)); onFormChange();
  };
  $('#ed-cancel', el).onclick = () => popSheet();
  $('#ed-save', el).onclick = () => saveEvent().catch((e) => { $('#ed-save', el).disabled = false; handleErr(e); });
  const del = $('#ed-del', el); if (del) del.onclick = () => deleteEvent(ev).catch(handleErr);
  updateTotal();
}
function focusLast(sel, per) { const ins = $$(sel + ' input', editor.el); if (ins.length) ins[ins.length - per].focus(); }
function drawLines() {
  const f = editor.form, el = editor.el;
  $('#svc-lines', el).innerHTML = f.services.map((s, i) => `
    <div class="line" data-i="${i}"><button class="minus" data-x aria-label="Remove">−</button>
      <input data-k="name" list="dl-svc" placeholder="Service, e.g. Hydrating facial" value="${esc(s.name)}" autocomplete="off">
      <input data-k="price" class="amt" inputmode="decimal" placeholder="${priceHint('services', s.name)}" value="${esc(s.price)}"></div>`).join('');
  $('#prod-lines', el).innerHTML = f.products.map((p, i) => `
    <div class="line" data-i="${i}"><button class="minus" data-x aria-label="Remove">−</button>
      <input data-k="name" list="dl-prod" placeholder="Product" value="${esc(p.name)}" autocomplete="off">
      <input data-k="qty" class="qty" inputmode="numeric" value="${esc(p.qty)}" aria-label="Quantity">
      <input data-k="price" class="amt" inputmode="decimal" placeholder="${priceHint('products', p.name)}" value="${esc(p.price)}"></div>`).join('');
  [['#svc-lines', 'services'], ['#prod-lines', 'products']].forEach(([sel, key]) => {
    const root = $(sel, el);
    root.oninput = (e) => {
      const row = e.target.closest('[data-i]'); if (!row || !e.target.dataset.k) return;
      f[key][+row.dataset.i][e.target.dataset.k] = e.target.value;
      if (e.target.dataset.k === 'name') row.querySelector('[data-k=price]').placeholder = priceHint(key, e.target.value);
      onFormChange();
    };
    root.onclick = (e) => {
      if (!e.target.closest('[data-x]')) return;
      f[key].splice(+e.target.closest('[data-i]').dataset.i, 1); drawLines(); onFormChange();
    };
  });
}
function priceHint(list, name) {
  const it = S[list].find((x) => x.name.toLowerCase() === String(name || '').trim().toLowerCase());
  return it && it.lastPrice != null ? 'Last ' + it.lastPrice : 'S$';
}
function onFormChange() { updateTotal(); saveDraftIfOpen(); }
function updateTotal() {
  if (!editor) return;
  const el = $('#total', editor.el); if (el) el.textContent = money(workTotals(cleanWork(editor.form)).total);
}
function cleanWork(f) {
  return {
    customer: String(f.customer || '').trim(), phone: String(f.phone || '').trim(), payment: f.payment || '',
    services: f.services.filter((s) => String(s.name).trim() || String(s.price).trim()).map((s) => ({ name: String(s.name).trim(), price: num(s.price) })),
    products: f.products.filter((p) => String(p.name).trim() || String(p.price).trim()).map((p) => ({ name: String(p.name).trim(), qty: p.qty === '' ? 1 : num(p.qty), price: num(p.price) }))
  };
}
function saveDraftIfOpen() {
  if (!editor) return;
  store.set('draft', { form: editor.form, ref: editor.ev ? { calId: editor.ev.calId, id: editor.ev.id } : null, ts: Date.now() });
}
async function restoreDraft() {
  const d = store.get('draft');
  if (!d || Date.now() - d.ts > 6 * 3600e3) { store.del('draft'); return; }
  let ev = null;
  if (d.ref) {
    try { ev = normEvent(await api(`${CAL}/calendars/${encodeURIComponent(d.ref.calId)}/events/${encodeURIComponent(d.ref.id)}`), d.ref.calId); }
    catch (e) { if (e instanceof AuthPending) throw e; store.del('draft'); return; }
  }
  const el = pushSheet(''); el.classList.add('modal');
  editor = { ev, form: d.form, el };
  drawEditor();
  toast('Your unsaved changes were restored');
}
async function saveEvent() {
  const { ev, form: f, el } = editor;
  const w = f.work ? cleanWork(f) : null;
  if (f.work && !w.customer) { toast('Please enter the customer name'); $('#f-customer', el).focus(); return; }
  if (!f.work && !String(f.title).trim()) { toast('Please enter a title'); $('#f-title', el).focus(); return; }
  if (!f.startDate) { toast('Please choose a date'); return; }
  let start, end;
  if (f.allDay) {
    const ed = f.endDate && f.endDate >= f.startDate ? f.endDate : f.startDate;
    start = { date: f.startDate }; end = { date: ymd(addDays(parseYmd(ed), 1)) };
  } else {
    const s = new Date(`${f.startDate}T${f.startTime || '10:00'}`);
    let e = new Date(`${f.endDate || f.startDate}T${f.endTime || f.startTime}`);
    if (!(e > s)) e = new Date(s.getTime() + 3600e3);
    start = { dateTime: isoLocal(s), timeZone: TZ }; end = { dateTime: isoLocal(e), timeZone: TZ };
  }
  $('#ed-save', el).disabled = true;
  // Start from the latest full copy of the event, so details we don't show (guests, video links,
  // changes made on another device) are kept when we save.
  const evUrl = ev && `${CAL}/calendars/${encodeURIComponent(ev.calId)}/events/${encodeURIComponent(ev.id)}`;
  const body = ev ? await api(evUrl) : {};
  body.summary = String(f.title).trim() || (w ? autoTitle(w.customer) : '');
  body.location = f.location || '';
  body.description = (String(f.notes || '').trim() + (w ? MARK + workSummary(w) : '')).trim();
  body.start = start; body.end = end;
  if (f.reminder === 'default') body.reminders = { useDefault: true };
  else body.reminders = { useDefault: false, overrides: Number(f.reminder) >= 0 ? [{ method: 'popup', minutes: Number(f.reminder) }] : [] };
  const priv = { ...((body.extendedProperties && body.extendedProperties.private) || {}) };
  Object.keys(priv).forEach((k) => { if (k.startsWith('gb')) delete priv[k]; });
  if (w) Object.assign(priv, encodeWork(w));
  body.extendedProperties = { ...(body.extendedProperties || {}), private: priv };
  if (f.color && GCOLORS[f.color]) { body.colorId = String(f.color); priv.gbCol = String(f.color); body.extendedProperties.private = priv; }
  else if (w) body.colorId = WORK_COLOR;
  else delete body.colorId;
  let calId = ev ? ev.calId : (w ? workCalId() : (f.calId || workCalId()));
  const base = `${CAL}/calendars/${encodeURIComponent(calId)}/events`;
  let saved;
  if (ev) saved = await api(evUrl, { method: 'PUT', json: body });
  else saved = await api(base, { method: 'POST', json: body });
  // A personal event turned into a client appointment moves to the client calendar,
  // so it is counted in Reports and Customers.
  if (ev && w && calId !== workCalId() && !ev.recurring) {
    try {
      saved = await api(`${evUrl}/move?destination=${encodeURIComponent(workCalId())}`, { method: 'POST' });
      calId = workCalId();
    } catch (e) { if (e instanceof AuthPending) throw e; console.warn('move failed', e); }
  }
  if (w) {
    w.services.forEach((s) => rememberItem('services', s.name, s.price));
    w.products.forEach((p) => rememberItem('products', p.name, p.price));
    rememberCustomer(w.customer, w.phone, f.startDate);
    saveSettings();
  }
  invalidateCache();
  if (saved && saved.id) applyLocal(ev ? ev.id : null, saved, calId);
  selDate = parseYmd(f.startDate);
  viewMonth = new Date(selDate.getFullYear(), selDate.getMonth(), 1);
  if (tab === 'calendar' && calView === 'year') calView = 'month';
  dayScrolled = null;
  closeAllSheets();
  toast(ev ? 'Saved' : 'Added');
  render();
}

/* ---------- Customers (Contacts style) ---------- */
let custSearch = '';
function renderCustomers() {
  setNav('', iconBtn('plus', 'nav-add'));
  $('#nav-add').onclick = () => openEditor(null, { work: true, date: ymd(new Date()) });
  const list = Object.entries(S.customers).filter(([, c]) => c && c.name).sort((a, b) => String(a[1].name).localeCompare(String(b[1].name)));
  $('#view').innerHTML = `<div class="page"><div class="large-title">Customers</div>
    <input class="searchbar" id="c-search" type="search" placeholder="Search" value="${esc(custSearch)}">
    <div id="c-list"></div></div>`;
  const draw = () => {
    const q = custSearch.trim().toLowerCase();
    const rows = list.filter(([, c]) => !q || c.name.toLowerCase().includes(q) || (c.phone || '').includes(q));
    if (!rows.length) { $('#c-list').innerHTML = `<div class="empty">${list.length ? 'No results' : 'Customers appear here after you add a client appointment.'}</div>`; return; }
    const groups = {};
    rows.forEach(([k, c]) => { const ch = String(c.name).charAt(0); const L = /[a-z]/i.test(ch) ? ch.toUpperCase() : '#'; (groups[L] = groups[L] || []).push([k, c]); });
    $('#c-list').innerHTML = Object.keys(groups).sort().map((L) => `<div class="group-label">${L}</div><div class="group">${groups[L].map(([k, c]) =>
      `<button class="row" data-k="${esc(k)}"><span>${esc(c.name)}</span><span class="val muted small">${c.lastVisit ? fmtShort(parseYmd(c.lastVisit)) : ''}</span></button>`).join('')}</div>`).join('') +
      `<div class="foot-note">${rows.length} customer${rows.length === 1 ? '' : 's'}</div>`;
    $$('#c-list [data-k]').forEach((b) => b.onclick = () => openCustomer(b.dataset.k).catch(handleErr));
  };
  $('#c-search').oninput = (e) => { custSearch = e.target.value; draw(); };
  draw();
}
async function openCustomer(key) {
  const c = S.customers[key] || { name: key, phone: '', notes: '' };
  const el = pushSheet(`<div class="sheet-nav"><button class="nav-back" data-close>${IC.chev}<span>Customers</span></button><span></span><span></span></div>
    <div class="sheet-body" id="cu-body"><div class="spinner"></div></div>`);
  el.classList.add('grouped');
  const evs = (await workEvents()).filter((e) => custKey(e.work.customer) === key);
  if (!sheets.includes(el)) return;
  const past = evs.filter((e) => e.start <= new Date());
  const total = past.reduce((a, e) => a + workTotals(e.work).total, 0);
  const prodCount = {};
  past.forEach((e) => e.work.products.forEach((p) => { if (p.name) prodCount[p.name] = (prodCount[p.name] || 0) + (num(p.qty) || 1); }));
  const topProds = Object.entries(prodCount).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const list = [...evs].reverse();
  $('#cu-body', el).innerHTML = `
    <div class="contact-head"><div class="big-avatar">${esc(c.name.charAt(0).toUpperCase())}</div><h1>${esc(c.name)}</h1>
      <div class="actions">
        <button class="action" id="cu-book"><span>${IC.plus}</span>book</button>
        ${c.phone ? `<a class="action" href="tel:${esc(c.phone.replace(/\s/g, ''))}"><span><svg viewBox="0 0 24 24"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/></svg></span>call</a>` : ''}
      </div></div>
    <div class="group">
      <div class="row"><span>Visits</span><span class="val">${past.length}</span></div>
      <div class="row"><span>Total spent</span><span class="val">${money(total)}</span></div>
      <div class="row"><span>Average per visit</span><span class="val">${money(past.length ? total / past.length : 0)}</span></div>
      <div class="row"><span>First visit</span><span class="val">${past.length ? fmtShort(past[0].start) + ' ' + past[0].start.getFullYear() : '–'}</span></div>
    </div>
    <div class="group"><input class="row-input" id="cu-phone" type="tel" value="${esc(c.phone || '')}" placeholder="Phone"></div>
    <div class="group-label">NOTES</div>
    <div class="group"><textarea class="row-input notes-in" id="cu-notes" placeholder="Skin type, allergies, preferences">${esc(c.notes || '')}</textarea></div>
    ${topProds.length ? `<div class="group-label">PRODUCTS BOUGHT</div><div class="group">${topProds.map(([n, q]) => `<div class="row"><span>${esc(n)}</span><span class="val">× ${q}</span></div>`).join('')}</div>` : ''}
    <div class="group-label">VISITS</div>
    <div class="group">${list.length ? list.map((e, i) => `<button class="row" data-i="${i}"><span>${fmtShort(e.start)} ${e.start.getFullYear()}<span class="sub">${esc(e.work.services.map((s) => s.name).filter(Boolean).join(', ') || e.title)}${e.work.products.length ? ' + ' + e.work.products.length + ' product(s)' : ''}</span></span>
      <span class="val">${money(workTotals(e.work).total)}</span></button>`).join('') : '<div class="row muted">No visits yet</div>'}</div>`;
  const saveC = () => {
    if (!S.customers[key]) S.customers[key] = { name: c.name, lastVisit: null };
    S.customers[key].phone = $('#cu-phone', el).value.trim(); S.customers[key].notes = $('#cu-notes', el).value; saveSettings();
  };
  $('#cu-phone', el).onchange = saveC; $('#cu-notes', el).onchange = saveC;
  $('#cu-book', el).onclick = () => { saveC(); openEditor(null, { work: true, customer: c.name, phone: $('#cu-phone', el).value.trim(), date: ymd(new Date()) }); };
  $$('#cu-body [data-i]', el).forEach((b) => b.onclick = () => openDetails(list[+b.dataset.i]));
}
/* ---------- Reports ---------- */
let rep = { from: null, to: null, preset: 'thisMonth', data: null, auto: false };
// All client appointments (one request, cached until something changes)
let workHist = null;
async function workEvents(minEnd) {
  const want = minEnd || addDays(new Date(), 400);
  if (workHist && workHist.end >= want) return (await workHist.p);
  const end = new Date(Math.max(want, addDays(new Date(), 400)));
  const p = listEvents(workCalId(), HISTORY_START, end, '&privateExtendedProperty=' + encodeURIComponent('gbWork=1'))
    .then((items) => items.map((e) => normEvent(e, workCalId())).filter((e) => e.work));
  const h = { end, p };
  workHist = h;
  p.catch(() => { if (workHist === h) workHist = null; });
  return p;
}
function presetRange(p) {
  const n = new Date();
  if (p === 'thisMonth') return [new Date(n.getFullYear(), n.getMonth(), 1), new Date(n.getFullYear(), n.getMonth() + 1, 0)];
  if (p === 'lastMonth') return [new Date(n.getFullYear(), n.getMonth() - 1, 1), new Date(n.getFullYear(), n.getMonth(), 0)];
  if (p === 'thisYear') return [new Date(n.getFullYear(), 0, 1), new Date(n.getFullYear(), 11, 31)];
  if (p === 'last30') return [addDays(n, -29), n];
  return null;
}
function renderReports() {
  setNav('', '');
  if (!rep.from) { const [a, b] = presetRange('thisMonth'); rep.from = ymd(a); rep.to = ymd(b); }
  const view = $('#view');
  const presets = [['thisMonth', 'This Month'], ['lastMonth', 'Last Month'], ['last30', '30 Days'], ['thisYear', 'This Year']];
  view.innerHTML = `<div class="page"><div class="large-title">Reports</div>
    <div class="segmented">${presets.map(([k, l]) => `<button class="${rep.preset === k ? 'on' : ''}" data-p="${k}">${l}</button>`).join('')}</div>
    <div class="group">
      <div class="row"><span>From</span><input class="row-date" type="date" id="r-from" value="${rep.from}"></div>
      <div class="row"><span>To</span><input class="row-date" type="date" id="r-to" value="${rep.to}"></div>
    </div>
    <button class="btn-fill" id="r-go">Generate Report</button>
    <div id="r-out"></div></div>`;
  $$('[data-p]', view).forEach((b) => b.onclick = () => {
    rep.preset = b.dataset.p; const [a, c] = presetRange(rep.preset); rep.from = ymd(a); rep.to = ymd(c); rep.data = null; renderReports();
  });
  const clearPreset = () => { rep.preset = ''; rep.data = null; $$('[data-p]').forEach((b) => b.classList.remove('on')); };
  $('#r-from').onchange = (e) => { rep.from = e.target.value; clearPreset(); };
  $('#r-to').onchange = (e) => { rep.to = e.target.value; clearPreset(); };
  $('#r-go').onclick = () => runReport().catch(handleErr);
  if (rep.data) drawReport(rep.data);
  else if (rep.auto) { rep.auto = false; runReport().catch(handleErr); }
}
async function runReport() {
  if (!rep.from || !rep.to || rep.to < rep.from) { toast('Please choose a valid date range'); return; }
  $('#r-out').innerHTML = '<div class="spinner"></div>';
  const start = parseYmd(rep.from), end = addDays(parseYmd(rep.to), 1);
  const all = (await workEvents(end)).filter((e) => e.start < end);
  rep.data = computeReport(all, start, end);
  if (tab === 'reports') drawReport(rep.data);
  preloadLibs();
}
function computeReport(all, start, end) {
  const firstVisit = {};
  all.forEach((e) => { const k = custKey(e.work.customer); if (!firstVisit[k] || e.start < firstVisit[k]) firstVisit[k] = e.start; });
  const evs = all.filter((e) => e.start >= start && e.start < end).sort((a, b) => a.start - b.start);
  const R = { from: start, to: addDays(end, -1), appts: evs.length, svc: 0, prod: 0, total: 0, units: 0,
    customers: new Set(), newCust: new Set(), pay: {}, products: {}, services: {}, cust: {}, dow: Array(7).fill(0), dowCount: Array(7).fill(0), rows: [], buckets: [] };
  evs.forEach((e) => {
    const w = e.work, t = workTotals(w), k = custKey(w.customer);
    R.svc += t.svc; R.prod += t.prod; R.total += t.total; R.units += t.units;
    R.customers.add(k);
    if (firstVisit[k] && firstVisit[k] >= start) R.newCust.add(k);
    const pm = w.payment || 'Not recorded'; R.pay[pm] = (R.pay[pm] || 0) + t.total;
    w.products.forEach((p) => { const n = p.name || 'Unnamed product'; const q = p.qty === '' || p.qty == null ? 1 : num(p.qty);
      R.products[n] = R.products[n] || { q: 0, v: 0 }; R.products[n].q += q; R.products[n].v += q * num(p.price); });
    w.services.forEach((s) => { const n = s.name || 'Unnamed service'; R.services[n] = R.services[n] || { q: 0, v: 0 }; R.services[n].q += 1; R.services[n].v += num(s.price); });
    R.cust[k] = R.cust[k] || { name: w.customer, n: 0, v: 0 }; R.cust[k].n++; R.cust[k].v += t.total;
    R.dow[e.start.getDay()] += t.total; R.dowCount[e.start.getDay()]++;
    R.rows.push({ date: e.start, allDay: e.allDay, customer: w.customer, services: w.services.map((s) => s.name).filter(Boolean).join(', '),
      products: w.products.map((p) => `${p.name} ×${p.qty === '' || p.qty == null ? 1 : num(p.qty)}`).join(', '), svc: t.svc, prod: t.prod, total: t.total, payment: w.payment || '' });
  });
  // chart buckets
  const days = Math.round((end - start) / 864e5);
  const mode = days <= 31 ? 'day' : days <= 120 ? 'week' : 'month';
  const keyOf = (d) => mode === 'day' ? ymd(d) : mode === 'week' ? ymd(addDays(d, -((d.getDay() + 6) % 7))) : `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  const bmap = new Map();
  for (let d = new Date(start); d < end; d = addDays(d, 1)) { const k = keyOf(d); if (!bmap.has(k)) bmap.set(k, { k, d: new Date(d), v: 0 }); }
  evs.forEach((e) => { const b = bmap.get(keyOf(e.start)); if (b) b.v += workTotals(e.work).total; });
  R.buckets = [...bmap.values()]; R.mode = mode;
  R.nCust = R.customers.size; R.nNew = R.newCust.size;
  return R;
}
const sortV = (o) => Object.entries(o).sort((a, b) => b[1].v - a[1].v);
function hbars(entries, fmt) {
  const max = Math.max(1, ...entries.map((e) => e[1]));
  return entries.map(([l, v, extra]) => `<div class="hbar"><div class="top"><span>${esc(l)}</span><b>${fmt(v)}${extra ? ` <span class="muted small">${extra}</span>` : ''}</b></div>
    <div class="track"><div class="fill" style="width:${(v / max * 100).toFixed(1)}%"></div></div></div>`).join('');
}
function chartSvg(R) {
  const W = 340, H = 190, pl = 6, pr = 6, pt = 20, pb = 26;
  const n = R.buckets.length || 1, max = Math.max(1, ...R.buckets.map((b) => b.v));
  const bw = (W - pl - pr) / n, gap = Math.min(4, bw * 0.25);
  const lblEvery = Math.ceil(n / 6);
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Income chart">`;
  s += `<line x1="${pl}" x2="${W - pr}" y1="${H - pb}" y2="${H - pb}" stroke="#999"/>`;
  R.buckets.forEach((b, i) => {
    const h = (b.v / max) * (H - pt - pb), x = pl + i * bw + gap / 2, y = H - pb - h;
    if (b.v > 0) s += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(1, bw - gap).toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="#b85c74"><title>${esc(bucketLabel(b, R.mode))}: ${money(b.v)}</title></rect>`;
    if (i % lblEvery === 0) s += `<text x="${(x + (bw - gap) / 2).toFixed(1)}" y="${H - 6}" font-size="13" font-weight="700" text-anchor="middle" fill="#222">${esc(bucketLabel(b, R.mode, true))}</text>`;
  });
  s += `<text x="${pl}" y="14" font-size="13" font-weight="700" fill="#222">Peak ${money(max)}</text></svg>`;
  return s;
}
function bucketLabel(b, mode, short) {
  if (mode === 'day') return short ? String(b.d.getDate()) : fmtShort(b.d);
  if (mode === 'week') return short ? fmtShort(b.d) : 'Week of ' + fmtShort(b.d);
  return MONTHS[b.d.getMonth()].slice(0, 3) + (short ? '' : ' ' + b.d.getFullYear());
}
function drawReport(R) {
  const out = $('#r-out'); if (!out) return;
  if (!R.appts) { out.innerHTML = `<div class="empty">No client appointments between ${fmtShort(R.from)} and ${fmtShort(R.to)}.</div>`; return; }
  const busiest = R.dow.map((v, i) => [DOW[i], v, R.dowCount[i]]).filter((x) => x[2] > 0).sort((a, b) => b[1] - a[1]);
  out.innerHTML = `
    <div class="muted small" style="margin:0 2px 8px">${fmtDate(R.from)} – ${fmtDate(R.to)}</div>
    <div class="kpis">
      <div class="kpi hero"><div class="l">Total income</div><div class="v">${money(R.total)}</div></div>
      <div class="kpi"><div class="l">Services</div><div class="v">${money(R.svc)}</div></div>
      <div class="kpi"><div class="l">Product sales</div><div class="v">${money(R.prod)}</div></div>
      <div class="kpi"><div class="l">Appointments</div><div class="v">${R.appts}</div></div>
      <div class="kpi"><div class="l">Customers</div><div class="v">${R.nCust}</div></div>
      <div class="kpi"><div class="l">New customers</div><div class="v">${R.nNew}</div></div>
      <div class="kpi"><div class="l">Returning customers</div><div class="v">${R.nCust - R.nNew}</div></div>
      <div class="kpi"><div class="l">Average per appointment</div><div class="v">${money(R.total / R.appts)}</div></div>
      <div class="kpi"><div class="l">Products sold</div><div class="v">${+R.units.toFixed(2)}</div></div>
    </div>
    <div class="card chart"><h3>Income by ${R.mode}</h3>${chartSvg(R)}</div>
    <div class="card"><h3>Payment methods</h3>${hbars(Object.entries(R.pay).sort((a, b) => b[1] - a[1]), money)}</div>
    ${Object.keys(R.services).length ? `<div class="card"><h3>Services</h3>${hbars(sortV(R.services).slice(0, 8).map(([n, o]) => [n, o.v, '×' + o.q]), money)}</div>` : ''}
    ${Object.keys(R.products).length ? `<div class="card"><h3>Best-selling products</h3>${hbars(sortV(R.products).slice(0, 8).map(([n, o]) => [n, o.v, '×' + +o.q.toFixed(2)]), money)}</div>` : ''}
    <div class="card"><h3>Top customers</h3>${hbars(sortV(R.cust).slice(0, 8).map(([, o]) => [o.name, o.v, o.n + (o.n === 1 ? ' visit' : ' visits')]), money)}</div>
    <div class="card"><h3>Busiest days</h3>${hbars(busiest.map(([d, v, c]) => [d, v, c + ' appt']), money)}</div>
    <div class="card"><h3>Appointments</h3><div style="overflow-x:auto"><table class="t">
      <tr><th>Date</th><th>Customer</th><th class="r">Total</th><th>Paid</th></tr>
      ${R.rows.map((r) => `<tr><td>${fmtShort(r.date)}</td><td>${esc(r.customer)}<div class="muted small">${esc([r.services, r.products].filter(Boolean).join(' + '))}</div></td><td class="r">${money(r.total)}</td><td>${esc(r.payment)}</td></tr>`).join('')}
    </table></div></div>
    <div class="two"><button class="btn primary" id="x-pdf">Export PDF</button><button class="btn primary" id="x-xlsx">Export Excel</button></div>`;
  $('#x-pdf').onclick = () => exportPdf(R).catch(handleErr);
  $('#x-xlsx').onclick = () => exportXlsx(R).catch(handleErr);
}

/* ---------- Exports ---------- */
function loadScript(src) {
  return new Promise((res, rej) => {
    const ex = document.querySelector(`script[src="${src}"]`);
    if (ex) { if (ex.dataset.loaded) return res(); ex.addEventListener('load', res); ex.addEventListener('error', rej); return; }
    const s = document.createElement('script'); s.src = src;
    s.onload = () => { s.dataset.loaded = '1'; res(); };
    s.onerror = () => rej(new Error('Could not load the export tool. Check your internet connection.'));
    document.head.appendChild(s);
  });
}
async function loadPdfLibs() { await loadScript(LIBS.jspdf); await loadScript(LIBS.autotable); }
function preloadLibs() { loadPdfLibs().catch(() => {}); loadScript(LIBS.xlsx).catch(() => {}); }
const fileStamp = (R) => `${ymd(R.from)}_to_${ymd(R.to)}`;
async function shareFile(blob, name) {
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
async function exportPdf(R) {
  toast('Preparing PDF…');
  await loadPdfLibs();
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  const accent = [184, 92, 116];
  doc.setFontSize(20); doc.setTextColor(...accent); doc.text('S_Cal – Income Report', 40, 50);
  doc.setFontSize(11); doc.setTextColor(90); doc.text(`${fmtDate(R.from)} to ${fmtDate(R.to)}`, 40, 70);
  const head = { fillColor: accent };
  doc.autoTable({ startY: 88, head: [['Summary', '']], headStyles: head, theme: 'grid', columnStyles: { 1: { halign: 'right' } }, body: [
    ['Total income', money(R.total)], ['Services', money(R.svc)], ['Product sales', money(R.prod)],
    ['Appointments', R.appts], ['Customers', R.nCust], ['New customers', R.nNew], ['Returning customers', R.nCust - R.nNew],
    ['Average per appointment', money(R.total / R.appts)], ['Products sold (units)', +R.units.toFixed(2)]] });
  doc.autoTable({ head: [['Payment method', 'Amount']], headStyles: head, columnStyles: { 1: { halign: 'right' } },
    body: Object.entries(R.pay).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, money(v)]) });
  if (Object.keys(R.products).length) doc.autoTable({ head: [['Product', 'Qty', 'Revenue']], headStyles: head, columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' } },
    body: sortV(R.products).map(([n, o]) => [n, +o.q.toFixed(2), money(o.v)]) });
  if (Object.keys(R.services).length) doc.autoTable({ head: [['Service', 'Count', 'Revenue']], headStyles: head, columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' } },
    body: sortV(R.services).map(([n, o]) => [n, o.q, money(o.v)]) });
  doc.autoTable({ head: [['Customer', 'Visits', 'Spent']], headStyles: head, columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' } },
    body: sortV(R.cust).map(([, o]) => [o.name, o.n, money(o.v)]) });
  doc.autoTable({ head: [['Date', 'Customer', 'Services', 'Products', 'Total', 'Payment']], headStyles: head, styles: { fontSize: 8 },
    columnStyles: { 4: { halign: 'right' } },
    body: R.rows.map((r) => [ymd(r.date) + (r.allDay ? '' : ' ' + hm(r.date)), r.customer, r.services, r.products, money(r.total), r.payment]) });
  await shareFile(doc.output('blob'), `S_Cal_Report_${fileStamp(R)}.pdf`);
}
async function exportXlsx(R) {
  toast('Preparing Excel…');
  await loadScript(LIBS.xlsx);
  const X = window.XLSX, wb = X.utils.book_new();
  const summary = [['S_Cal – Income Report'], ['From', ymd(R.from)], ['To', ymd(R.to)], [],
    ['Total income (S$)', R.total], ['Services (S$)', R.svc], ['Product sales (S$)', R.prod], ['Appointments', R.appts],
    ['Customers', R.nCust], ['New customers', R.nNew], ['Returning customers', R.nCust - R.nNew],
    ['Average per appointment (S$)', +(R.total / R.appts).toFixed(2)], ['Products sold (units)', R.units], [],
    ['Payment method', 'Amount (S$)'], ...Object.entries(R.pay).map(([k, v]) => [k, v])];
  X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet(summary), 'Summary');
  X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([['Date', 'Time', 'Customer', 'Services', 'Services (S$)', 'Products', 'Products (S$)', 'Total (S$)', 'Payment'],
    ...R.rows.map((r) => [ymd(r.date), r.allDay ? '' : hm(r.date), r.customer, r.services, r.svc, r.products, r.prod, r.total, r.payment])]), 'Appointments');
  X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([['Product', 'Qty', 'Revenue (S$)'], ...sortV(R.products).map(([n, o]) => [n, o.q, o.v])]), 'Products');
  X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([['Service', 'Count', 'Revenue (S$)'], ...sortV(R.services).map(([n, o]) => [n, o.q, o.v])]), 'Services');
  X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([['Customer', 'Visits', 'Spent (S$)'], ...sortV(R.cust).map(([, o]) => [o.name, o.n, o.v])]), 'Customers');
  const buf = X.write(wb, { bookType: 'xlsx', type: 'array' });
  await shareFile(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `S_Cal_Report_${fileStamp(R)}.xlsx`);
}


/* ---------- Settings view ---------- */
function renderSettings() {
  setNav('', '');
  const writable = cals.filter((c) => c.writable);
  const itemRows = (key) => S[key].length ? S[key].map((p, i) => `<div class="row"><span>${esc(p.name)}${p.lastPrice != null ? `<span class="sub">Last price ${money(p.lastPrice)}</span>` : ''}</span>
    <button class="minus" data-del="${key}" data-i="${i}" aria-label="Remove">−</button></div>`).join('') : '<div class="row muted small">None yet. Added automatically when you save appointments.</div>';
  $('#view').innerHTML = `<div class="page"><div class="large-title">Settings</div>
    <div class="group-label">ACCOUNT</div>
    <div class="group"><div class="row"><span>Google account</span><span class="val muted small">${esc(store.get('email', ''))}</span></div>
      <button class="row center red" id="s-out">Sign Out</button></div>

    <div class="group-label">SHOW CALENDARS</div>
    <div class="group">${cals.map((c) => `<label class="row"><span><i class="cdot" style="background:${esc(c.id === workCalId() ? CLIENT_COLOR : c.color)}"></i>${esc(c.name)}</span>
      <span class="switch"><input type="checkbox" data-cal="${esc(c.id)}" ${visibleCalIds().includes(c.id) ? 'checked' : ''} ${c.id === workCalId() ? 'disabled' : ''}><i></i></span></label>`).join('') || '<div class="row muted">No calendars found</div>'}</div>

    <div class="group-label">DEFAULTS</div>
    <div class="group">
      <div class="row"><span>Client appointments go to</span><select class="row-select" id="s-work">${writable.map((c) => `<option value="${esc(c.id)}"${c.id === workCalId() ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
      <div class="row"><span>Default alert</span><select class="row-select" id="s-rem">${REMINDERS.map(([v, l]) => `<option value="${v}"${S.reminder === v ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
    </div>

    <div class="group-label">SAVED SERVICES</div>
    <div class="group">${itemRows('services')}<div class="row"><input class="inline-in" id="s-svc" placeholder="Add a service"><button class="nav-txt" id="s-svc-add">Add</button></div></div>
    <div class="group-label">SAVED PRODUCTS</div>
    <div class="group">${itemRows('products')}<div class="row"><input class="inline-in" id="s-prod" placeholder="Add a product"><button class="nav-txt" id="s-prod-add">Add</button></div></div>

    <div class="group"><button class="row center red-text" id="s-rebuild">Rebuild Customer List from Calendar</button></div>
    <div class="foot-note">S_Cal keeps everything in your own Google account: appointments in Google Calendar, saved lists in a hidden Google Drive folder.</div></div>`;
  $('#s-out').onclick = signOut;
  $$('[data-cal]').forEach((cb) => cb.onchange = () => {
    const set = new Set(S.visibleCals || []); cb.checked ? set.add(cb.dataset.cal) : set.delete(cb.dataset.cal);
    S.visibleCals = [...set]; saveSettings(); invalidateCache();
  });
  $('#s-work').onchange = (e) => { S.workCal = e.target.value; saveSettings(); invalidateCache(); renderSettings(); };
  $('#s-rem').onchange = (e) => { S.reminder = Number(e.target.value); saveSettings(); toast('Saved'); };
  $$('[data-del]').forEach((b) => b.onclick = () => { S[b.dataset.del].splice(+b.dataset.i, 1); saveSettings(); renderSettings(); });
  const adder = (inp, key) => () => { const v = $(inp).value.trim(); if (!v) return; rememberItem(key, v, null); saveSettings(); renderSettings(); };
  $('#s-svc-add').onclick = adder('#s-svc', 'services');
  $('#s-prod-add').onclick = adder('#s-prod', 'products');
  $('#s-svc').onkeydown = (e) => { if (e.key === 'Enter') adder('#s-svc', 'services')(); };
  $('#s-prod').onkeydown = (e) => { if (e.key === 'Enter') adder('#s-prod', 'products')(); };
  $('#s-rebuild').onclick = () => rebuildCustomers().catch(handleErr);
}
async function rebuildCustomers() {
  toast('Scanning calendar…');
  const evs = (await workEvents()).filter((e) => e.work.customer);
  evs.forEach((e) => {
    rememberCustomer(e.work.customer, e.work.phone, e.start <= new Date() ? ymd(e.start) : null);
    e.work.services.forEach((s) => rememberItem('services', s.name, null));
    e.work.products.forEach((p) => rememberItem('products', p.name, null));
  });
  saveSettings(); toast(`Done: ${Object.keys(S.customers).length} customers`); renderSettings();
}

/* ---------- Boot ---------- */
async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((r) => r.update()).catch(() => {});
  const ret = handleAuthReturn();
  if (!configured()) return showLogin();
  if (ret && ret.error) {
    const quiet = ['interaction_required', 'login_required', 'consent_required', 'account_selection_required'].includes(ret.error);
    return showLogin(quiet ? '' : (ret.error === 'access_denied' ? 'Sign-in was cancelled.' : 'Sign-in failed (' + ret.error + '). Please try again.'));
  }
  if (!tokenValid()) { if (store.get('email')) return reauth(); return showLogin(); }
  showApp();
  switchTab('calendar');   // draws straight away from what's saved on the phone, then refreshes
  try {
    const before = visKey() + '#' + workCalId() + '#' + S.reminder;
    await Promise.all([
      store.get('email') ? null : api('https://www.googleapis.com/oauth2/v3/userinfo').then((u) => store.set('email', u.email)),
      loadCalendars(), loadSettings()]);
    applyCalDefaults();
    // Only fetch events again if the settings changed what should be shown
    if (visKey() + '#' + workCalId() + '#' + S.reminder !== before) { invalidateCache(); if (!editor) render(); }
    await restoreDraft();
  } catch (e) { handleErr(e); }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || $('#shell').hidden) return;
  if (!tokenValid(5 * 60000)) { if (!editor) reauth(); return; }
  $('#today-num').textContent = new Date().getDate();
  if (!editor && tab === 'calendar') { invalidateCache(); render(); }
});
boot();
