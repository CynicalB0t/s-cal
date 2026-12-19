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
  if (e instanceof AuthPending) return;
  console.error(e);
  toast(navigator.onLine === false ? 'No internet connection' : 'Something went wrong: ' + (e.message || e), 4000);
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
  $('#shell').hidden = true; $('#sheet').hidden = true;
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
  ['token', 'email', 'settings', 'settingsFileId', 'cals', 'draft', 'silentTs'].forEach(store.del);
  location.reload();
}

/* ---------- Settings (Google Drive hidden app folder) ---------- */
const defaultSettings = () => ({ products: [], services: [], customers: {}, visibleCals: null, workCal: null, reminder: 60 });
let S = Object.assign(defaultSettings(), store.get('settings', {}));
let settingsFileId = store.get('settingsFileId', null);
let saveT;

async function loadSettings() {
  const q = encodeURIComponent("name='settings.json'");
  const r = await api(`${DRIVE}/files?spaces=appDataFolder&q=${q}&fields=files(id)`);
  if (r.files && r.files.length) {
    settingsFileId = r.files[0].id; store.set('settingsFileId', settingsFileId);
    const data = await api(`${DRIVE}/files/${settingsFileId}?alt=media`);
    const obj = typeof data === 'string' ? JSON.parse(data || '{}') : data;
    S = Object.assign(defaultSettings(), obj);
    store.set('settings', S);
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
const monthCache = new Map();

async function loadCalendars() {
  const r = await api(`${CAL}/users/me/calendarList?minAccessRole=reader&maxResults=250`);
  cals = (r.items || []).filter((c) => !c.deleted).map((c) => ({
    id: c.id, name: c.summaryOverride || c.summary, color: c.backgroundColor || '#b85c74',
    writable: ['owner', 'writer'].includes(c.accessRole), primary: !!c.primary, selected: !!c.selected
  })).sort((a, b) => (b.primary - a.primary) || a.name.localeCompare(b.name));
  store.set('cals', cals);
  let changed = false;
  if (!S.visibleCals) { S.visibleCals = cals.filter((c) => c.primary || c.selected).map((c) => c.id); changed = true; }
  if (!S.workCal || !cals.some((c) => c.id === S.workCal)) { S.workCal = (cals.find((c) => c.primary) || cals[0] || {}).id || 'primary'; changed = true; }
  if (changed) saveSettings();
}
const workCalId = () => S.workCal || 'primary';
const calById = (id) => cals.find((c) => c.id === id) || { id, name: 'Calendar', color: '#b85c74', writable: id === workCalId() };
const visibleCalIds = () => {
  const ids = (S.visibleCals || []).filter((id) => cals.some((c) => c.id === id));
  if (!ids.includes(workCalId())) ids.unshift(workCalId());
  return ids;
};

async function listEvents(calId, tMin, tMax, extra = '') {
  let out = [], pt = '';
  do {
    const u = `${CAL}/calendars/${encodeURIComponent(calId)}/events?singleEvents=true&orderBy=startTime&maxResults=2500` +
      `&timeMin=${encodeURIComponent(tMin.toISOString())}&timeMax=${encodeURIComponent(tMax.toISOString())}${extra}` +
      (pt ? '&pageToken=' + encodeURIComponent(pt) : '');
    const r = await api(u);
    out = out.concat(r.items || []);
    pt = r.nextPageToken;
  } while (pt);
  return out;
}
async function eventsForRange(start, end) {
  const lists = await Promise.all(visibleCalIds().map((id) =>
    listEvents(id, start, end).then((items) => items.map((e) => normEvent(e, id)))
      .catch((err) => { if (err instanceof AuthPending) throw err; console.warn(id, err); return []; })));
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
  const json = JSON.stringify(w);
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
function invalidateCache() { monthCache.clear(); }

/* ---------- App shell & tabs ---------- */
let tab = 'calendar';
function showApp() {
  $('#login').hidden = true; $('#shell').hidden = false;
  $$('.tabs button').forEach((b) => b.onclick = () => switchTab(b.dataset.tab));
  $('#fab').onclick = openAddMenu;
}
function switchTab(t) {
  tab = t;
  $$('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  $('#fab').hidden = !(t === 'calendar' || t === 'customers');
  window.scrollTo(0, 0);
  render();
}
function render() {
  const fn = { calendar: renderCalendar, customers: renderCustomers, reports: renderReports, settings: renderSettings }[tab];
  Promise.resolve(fn()).catch(handleErr);
}
function openMenu(items) {
  const m = $('#menu');
  m.innerHTML = `<div class="menu">${items.map((it, i) => `<button data-i="${i}">${esc(it[0])}</button>`).join('')}<button class="cancel">Cancel</button></div>`;
  m.hidden = false;
  m.onclick = (e) => {
    const b = e.target.closest('button');
    if (e.target === m || (b && b.classList.contains('cancel'))) { m.hidden = true; return; }
    if (b) { m.hidden = true; items[+b.dataset.i][1](); }
  };
}
function openAddMenu() {
  openMenu([
    ['💆‍♀️  Client appointment', () => openEditor(null, { work: true })],
    ['📅  Personal event', () => openEditor(null, { work: false })]
  ]);
}

/* ---------- Calendar view ---------- */
let curMonth = new Date(); curMonth.setDate(1);
let selDay = ymd(new Date());
let renderSeq = 0;

async function getMonthEvents(y, m) {
  const key = `${y}-${m}`;
  if (monthCache.has(key)) return monthCache.get(key);
  const first = new Date(y, m, 1);
  const gs = addDays(first, -first.getDay());
  const evs = await eventsForRange(gs, addDays(gs, 42));
  monthCache.set(key, evs);
  return evs;
}
function eventDays(ev) {
  const out = [];
  let d = new Date(ev.start.getFullYear(), ev.start.getMonth(), ev.start.getDate());
  const last = ev.allDay ? addDays(ev.end, -1) : new Date(ev.end.getTime() - 1);
  for (let i = 0; d <= last && i < 62; i++, d = addDays(d, 1)) out.push(ymd(d));
  if (!out.length) out.push(ymd(ev.start));
  return out;
}
async function renderCalendar() {
  const seq = ++renderSeq;
  const y = curMonth.getFullYear(), m = curMonth.getMonth();
  const view = $('#view');
  const cached = monthCache.get(`${y}-${m}`);
  drawCalendar(cached || [], !cached);
  if (!cached) {
    const evs = await getMonthEvents(y, m);
    if (seq === renderSeq && tab === 'calendar') drawCalendar(evs, false);
  }
  function drawCalendar(evs, loading) {
    const first = new Date(y, m, 1), gs = addDays(first, -first.getDay()), today = ymd(new Date());
    const byDay = {};
    evs.forEach((ev) => eventDays(ev).forEach((d) => (byDay[d] = byDay[d] || []).push(ev)));
    let cells = DOW.map((d) => `<div class="cal-dow">${d[0]}</div>`).join('');
    for (let i = 0; i < 42; i++) {
      const d = addDays(gs, i), k = ymd(d), list = byDay[k] || [];
      const dots = list.slice(0, 4).map((ev) => `<span class="dot" style="background:${ev.work ? 'var(--accent)' : esc(calById(ev.calId).color)}"></span>`).join('');
      cells += `<button class="cal-day${d.getMonth() !== m ? ' other' : ''}${k === today ? ' today' : ''}${k === selDay ? ' sel' : ''}" data-d="${k}">
        <span class="n">${d.getDate()}</span><span class="dots">${dots}</span></button>`;
    }
    const dayEvs = (byDay[selDay] || []);
    const sd = parseYmd(selDay);
    const dayIncome = dayEvs.filter((e) => e.work).reduce((a, e) => a + workTotals(e.work).total, 0);
    view.innerHTML = `
      <div class="cal-head">
        <h2>${MONTHS[m]} ${y}</h2>
        <button class="icon-btn" id="prev" aria-label="Previous month">‹</button>
        <button class="btn" id="today">Today</button>
        <button class="icon-btn" id="next" aria-label="Next month">›</button>
      </div>
      <div class="cal-grid">${cells}</div>
      <div class="day-head row"><span>${fmtDate(sd)}</span><span class="spacer"></span>${dayIncome ? `<span class="amount">${money(dayIncome)}</span>` : ''}</div>
      ${loading ? '<div class="spinner"></div>' : (dayEvs.length ? dayEvs.map(evRow).join('') : '<div class="empty">Nothing planned. Tap + to add.</div>')}`;
    $('#prev').onclick = () => { curMonth = new Date(y, m - 1, 1); selDay = ymd(curMonth); renderCalendar().catch(handleErr); };
    $('#next').onclick = () => { curMonth = new Date(y, m + 1, 1); selDay = ymd(curMonth); renderCalendar().catch(handleErr); };
    $('#today').onclick = () => { curMonth = new Date(); curMonth.setDate(1); selDay = ymd(new Date()); renderCalendar().catch(handleErr); };
    $$('.cal-day', view).forEach((b) => b.onclick = () => {
      selDay = b.dataset.d;
      const d = parseYmd(selDay);
      if (d.getMonth() !== m) { curMonth = new Date(d.getFullYear(), d.getMonth(), 1); renderCalendar().catch(handleErr); }
      else drawCalendar(evs, loading);
    });
    bindEvRows(view, dayEvs);
  }
}
function evRow(ev, i) {
  const t = ev.allDay ? 'All day' : `${fmtTime(ev.start)}<br>${fmtTime(ev.end)}`;
  const color = ev.work ? 'var(--accent)' : calById(ev.calId).color;
  let sub = '';
  if (ev.work) {
    const tt = workTotals(ev.work);
    sub = `<div class="sub"><span class="badge">CLIENT</span>${esc([ev.work.services.map((s) => s.name).filter(Boolean).join(', '), ev.work.payment].filter(Boolean).join(' · '))}</div>`;
    return `<button class="ev" data-i="${i}"><span class="bar" style="background:${color}"></span><span class="time">${t}</span>
      <span class="body"><div class="title">${esc(ev.work.customer || ev.title)}</div>${sub}</span><span class="amount">${money(tt.total)}</span></button>`;
  }
  if (ev.location) sub = `<div class="sub">${esc(ev.location)}</div>`;
  return `<button class="ev" data-i="${i}"><span class="bar" style="background:${esc(color)}"></span><span class="time">${t}</span>
    <span class="body"><div class="title">${esc(ev.title)}</div>${sub}</span></button>`;
}
function bindEvRows(root, list) {
  $$('.ev[data-i]', root).forEach((b) => b.onclick = () => openEditor(list[+b.dataset.i]));
}

/* ---------- Event editor ---------- */
let editor = null; // { ev, form }

function blankForm(opts = {}) {
  const day = opts.date || selDay;
  const st = opts.start || '10:00';
  const [h, mi] = st.split(':').map(Number);
  const endD = new Date(2000, 0, 1, h + 1, mi);
  return {
    work: !!opts.work, title: '', allDay: false, startDate: day, endDate: day, startTime: st, endTime: hm(endD),
    location: '', notes: '', reminder: S.reminder, calId: workCalId(),
    customer: opts.customer || '', phone: opts.phone || '',
    services: opts.work ? [{ name: '', price: '' }] : [], products: [], payment: ''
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
    payment: w ? w.payment : ''
  };
}
const autoTitle = (customer) => `Facial – ${customer}`.trim();

function openEditor(ev, opts) {
  editor = { ev: ev || null, form: ev ? formFromEvent(ev) : blankForm(opts || {}) };
  drawEditor();
}
function drawEditor() {
  const { ev, form: f } = editor;
  const readOnly = ev && !ev.writable;
  const sheet = $('#sheet');
  const writable = cals.filter((c) => c.writable);
  const remOpts = REMINDERS.map(([v, l]) => `<option value="${v}"${String(f.reminder) === String(v) ? ' selected' : ''}>${l}</option>`).join('') +
    (f.reminder === 'default' ? '<option value="default" selected>Google default</option>' : '');
  const dl = (id, list) => `<datalist id="${id}">${list.map((x) => `<option value="${esc(x.name)}">`).join('')}</datalist>`;
  const custList = Object.values(S.customers).sort((a, b) => a.name.localeCompare(b.name));
  sheet.innerHTML = `
    <div class="sheet-head">
      <button class="btn" id="ed-cancel">Cancel</button>
      <h2>${ev ? (readOnly ? 'Event' : 'Edit') : (f.work ? 'New appointment' : 'New event')}</h2>
      ${readOnly ? '<span style="width:76px"></span>' : '<button class="btn primary" id="ed-save">Save</button>'}
    </div>
    <div class="sheet-body">
      ${readOnly ? '<div class="readonly-note">This calendar is view-only, so this event can’t be changed here.</div>' : ''}
      ${ev && ev.recurring && !readOnly ? '<div class="readonly-note">This is a repeating event. Changes apply to this day only.</div>' : ''}
      <label class="toggle"><span><b>Client appointment</b><br><span class="muted small">Track price, products and payment</span></span>
        <span class="switch"><input type="checkbox" id="f-work" ${f.work ? 'checked' : ''}><i></i></span></label>

      <div id="work-fields" ${f.work ? '' : 'hidden'}>
        <label class="field"><span>Customer name</span><input id="f-customer" list="dl-cust" value="${esc(f.customer)}" autocomplete="off" placeholder="e.g. Mrs Tan"></label>
        ${dl('dl-cust', custList)}
        <label class="field"><span>Phone (optional)</span><input id="f-phone" type="tel" value="${esc(f.phone)}"></label>

        <div class="section">Services</div>
        <div id="svc-lines"></div>
        <button class="add-line" id="add-svc">+ Add service</button>
        ${dl('dl-svc', S.services)}

        <div class="section">Products sold</div>
        <div class="line-item prod muted small" style="margin-bottom:4px"><span>Product</span><span>Qty</span><span>Price each</span><span></span></div>
        <div id="prod-lines"></div>
        <button class="add-line" id="add-prod">+ Add product</button>
        ${dl('dl-prod', S.products)}

        <div class="section">Payment</div>
        <div class="seg" id="pay">${PAY_METHODS.map((p) => `<button class="chip${f.payment === p ? ' on' : ''}" data-p="${p}">${p}</button>`).join('')}</div>

        <div class="total-box"><span>Total</span><span class="big-amt" id="total">S$0.00</span></div>
      </div>

      <label class="field"><span>${f.work ? 'Title (optional)' : 'Title'}</span><input id="f-title" value="${esc(f.title)}" placeholder="${f.work ? 'Auto: Facial – customer name' : 'e.g. Dinner with family'}"></label>

      <label class="toggle"><b>All day</b><span class="switch"><input type="checkbox" id="f-allday" ${f.allDay ? 'checked' : ''}><i></i></span></label>
      <div class="two">
        <label class="field"><span>Start date</span><input type="date" id="f-sdate" value="${f.startDate}"></label>
        <label class="field" id="w-stime" ${f.allDay ? 'hidden' : ''}><span>Start time</span><input type="time" id="f-stime" value="${f.startTime}"></label>
        <label class="field"><span>End date</span><input type="date" id="f-edate" value="${f.endDate}"></label>
        <label class="field" id="w-etime" ${f.allDay ? 'hidden' : ''}><span>End time</span><input type="time" id="f-etime" value="${f.endTime}"></label>
      </div>
      <label class="field"><span>Reminder</span><select id="f-rem">${remOpts}</select></label>
      ${!ev && !f.work && writable.length > 1 ? `<label class="field"><span>Calendar</span><select id="f-cal">${writable.map((c) => `<option value="${esc(c.id)}"${c.id === f.calId ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>` : ''}
      <label class="field"><span>Location</span><input id="f-loc" value="${esc(f.location)}"></label>
      <label class="field"><span>Notes</span><textarea id="f-notes">${esc(f.notes)}</textarea></label>
      ${ev && !readOnly ? '<button class="btn danger block" id="ed-del" style="margin-top:8px">Delete</button>' : ''}
    </div>`;
  sheet.hidden = false; sheet.scrollTop = 0;
  document.body.style.overflow = 'hidden';
  drawLines();

  const bind = (id, key, evName = 'input', get = (el) => el.value) => {
    const el = $('#' + id); if (!el) return;
    el.addEventListener(evName, () => { f[key] = get(el); onFormChange(); });
  };
  bind('f-customer', 'customer'); bind('f-phone', 'phone'); bind('f-title', 'title');
  bind('f-loc', 'location'); bind('f-notes', 'notes'); bind('f-edate', 'endDate', 'change'); bind('f-etime', 'endTime', 'change');
  bind('f-rem', 'reminder', 'change', (el) => (el.value === 'default' ? 'default' : Number(el.value)));
  bind('f-cal', 'calId', 'change');
  $('#f-customer').addEventListener('change', () => {
    const c = S.customers[custKey(f.customer)];
    if (c && c.phone && !f.phone) { f.phone = c.phone; $('#f-phone').value = c.phone; onFormChange(); }
  });
  $('#f-sdate').addEventListener('change', (e) => {
    const old = parseYmd(f.startDate), nu = e.target.value; if (!nu) return;
    const span = Math.round((parseYmd(f.endDate) - old) / 864e5);
    f.startDate = nu; f.endDate = ymd(addDays(parseYmd(nu), Math.max(0, span)));
    $('#f-edate').value = f.endDate; onFormChange();
  });
  $('#f-stime').addEventListener('change', (e) => {
    const nu = e.target.value; if (!nu) return;
    const toMin = (s) => { const [a, b] = s.split(':').map(Number); return a * 60 + b; };
    const dur = Math.max(15, toMin(f.endTime) - toMin(f.startTime));
    f.startTime = nu;
    const end = toMin(nu) + dur;
    if (end < 24 * 60) { f.endTime = `${pad(Math.floor(end / 60))}:${pad(end % 60)}`; $('#f-etime').value = f.endTime; }
    onFormChange();
  });
  $('#f-work').addEventListener('change', (e) => {
    f.work = e.target.checked;
    if (f.work && !f.services.length) f.services.push({ name: '', price: '' });
    drawEditor(); onFormChange();
  });
  $('#f-allday').addEventListener('change', (e) => {
    f.allDay = e.target.checked; $('#w-stime').hidden = f.allDay; $('#w-etime').hidden = f.allDay; onFormChange();
  });
  $('#add-svc').onclick = () => { f.services.push({ name: '', price: '' }); drawLines(); onFormChange(); focusLast('#svc-lines'); };
  $('#add-prod').onclick = () => { f.products.push({ name: '', qty: 1, price: '' }); drawLines(); onFormChange(); focusLast('#prod-lines'); };
  $('#pay').onclick = (e) => {
    const b = e.target.closest('[data-p]'); if (!b) return;
    f.payment = f.payment === b.dataset.p ? '' : b.dataset.p;
    $$('#pay .chip').forEach((c) => c.classList.toggle('on', c.dataset.p === f.payment)); onFormChange();
  };
  $('#ed-cancel').onclick = closeEditor;
  if ($('#ed-save')) $('#ed-save').onclick = () => saveEvent().catch((e) => { $('#ed-save').disabled = false; handleErr(e); });
  if ($('#ed-del')) $('#ed-del').onclick = () => deleteEvent().catch(handleErr);
  if (readOnly) $$('input,select,textarea,.add-line,.chip,.x-btn', sheet).forEach((el) => (el.disabled = true));
  updateTotal();
}
function focusLast(sel) { const ins = $$(sel + ' input'); if (ins.length) ins[ins.length - (sel === '#prod-lines' ? 3 : 2)].focus(); }
function drawLines() {
  const f = editor.form;
  $('#svc-lines').innerHTML = f.services.map((s, i) => `
    <div class="line-item" data-i="${i}">
      <input data-k="name" list="dl-svc" placeholder="e.g. Hydrating facial" value="${esc(s.name)}" autocomplete="off">
      <input data-k="price" inputmode="decimal" placeholder="${priceHint('services', s.name)}" value="${esc(s.price)}">
      <button class="x-btn" data-x aria-label="Remove">×</button></div>`).join('');
  $('#prod-lines').innerHTML = f.products.map((p, i) => `
    <div class="line-item prod" data-i="${i}">
      <input data-k="name" list="dl-prod" placeholder="Product" value="${esc(p.name)}" autocomplete="off">
      <input data-k="qty" inputmode="numeric" value="${esc(p.qty)}">
      <input data-k="price" inputmode="decimal" placeholder="${priceHint('products', p.name)}" value="${esc(p.price)}">
      <button class="x-btn" data-x aria-label="Remove">×</button></div>`).join('');
  [['#svc-lines', 'services'], ['#prod-lines', 'products']].forEach(([sel, key]) => {
    const root = $(sel);
    root.oninput = (e) => {
      const row = e.target.closest('[data-i]'); if (!row || !e.target.dataset.k) return;
      f[key][+row.dataset.i][e.target.dataset.k] = e.target.value;
      if (e.target.dataset.k === 'name') { const pi = row.querySelector('[data-k=price]'); pi.placeholder = priceHint(key, e.target.value); }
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
  const el = $('#total'); if (!el || !editor) return;
  el.textContent = money(workTotals(cleanWork(editor.form)).total);
}
function cleanWork(f) {
  return {
    customer: String(f.customer || '').trim(), phone: String(f.phone || '').trim(), payment: f.payment || '',
    services: f.services.filter((s) => String(s.name).trim() || String(s.price).trim()).map((s) => ({ name: String(s.name).trim(), price: num(s.price) })),
    products: f.products.filter((p) => String(p.name).trim() || String(p.price).trim()).map((p) => ({ name: String(p.name).trim(), qty: p.qty === '' ? 1 : num(p.qty), price: num(p.price) }))
  };
}
function closeEditor() {
  editor = null; store.del('draft');
  $('#sheet').hidden = true; $('#sheet').innerHTML = ''; document.body.style.overflow = '';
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
  editor = { ev, form: d.form };
  drawEditor();
  toast('Your unsaved changes were restored');
}

async function saveEvent() {
  const { ev, form: f } = editor;
  const w = f.work ? cleanWork(f) : null;
  if (f.work && !w.customer) { toast('Please enter the customer name'); $('#f-customer').focus(); return; }
  if (!f.work && !String(f.title).trim()) { toast('Please enter a title'); $('#f-title').focus(); return; }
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
  $('#ed-save').disabled = true;

  const body = ev ? JSON.parse(JSON.stringify(ev.raw)) : {};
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
  if (w) body.colorId = WORK_COLOR; else if (ev && ev.work && body.colorId === WORK_COLOR) delete body.colorId;

  const calId = ev ? ev.calId : (w ? workCalId() : (f.calId || workCalId()));
  const base = `${CAL}/calendars/${encodeURIComponent(calId)}/events`;
  if (ev) await api(`${base}/${encodeURIComponent(ev.id)}`, { method: 'PUT', json: body });
  else await api(base, { method: 'POST', json: body });

  if (w) {
    w.services.forEach((s) => rememberItem('services', s.name, s.price));
    w.products.forEach((p) => rememberItem('products', p.name, p.price));
    rememberCustomer(w.customer, w.phone, f.startDate);
    saveSettings();
  }
  if (f.reminder !== 'default' && Number(f.reminder) !== S.reminder && !ev) { /* keep per-event choice only */ }
  invalidateCache();
  selDay = f.startDate; curMonth = parseYmd(f.startDate); curMonth.setDate(1);
  closeEditor();
  toast('Saved ✓');
  render();
}
async function deleteEvent() {
  const { ev } = editor;
  if (!confirm(`Delete “${ev.title}”?`)) return;
  await api(`${CAL}/calendars/${encodeURIComponent(ev.calId)}/events/${encodeURIComponent(ev.id)}`, { method: 'DELETE' });
  invalidateCache(); closeEditor(); toast('Deleted'); render();
}

/* ---------- Customers ---------- */
let custSearch = '';
function renderCustomers() {
  const view = $('#view');
  const list = Object.entries(S.customers).sort((a, b) => a[1].name.localeCompare(b[1].name));
  view.innerHTML = `<h1 class="page-title">Customers</h1>
    <input class="search" id="c-search" placeholder="Search ${list.length} customers" value="${esc(custSearch)}">
    <div class="card" id="c-list" style="padding:4px 12px"></div>`;
  const draw = () => {
    const q = custSearch.trim().toLowerCase();
    const rows = list.filter(([, c]) => !q || c.name.toLowerCase().includes(q) || (c.phone || '').includes(q));
    $('#c-list').innerHTML = rows.length ? rows.map(([k, c]) => `
      <button class="list-item" data-k="${esc(k)}"><span class="avatar">${esc(c.name.charAt(0).toUpperCase())}</span>
      <span style="flex:1;min-width:0"><b>${esc(c.name)}</b><div class="muted small">${c.lastVisit ? 'Last visit ' + fmtShort(parseYmd(c.lastVisit)) : ''}${c.phone ? ' · ' + esc(c.phone) : ''}</div></span>
      <span class="muted">›</span></button>`).join('')
      : `<div class="empty">${list.length ? 'No match.' : 'Customers appear here after you save a client appointment.'}</div>`;
    $$('#c-list [data-k]').forEach((b) => b.onclick = () => openCustomer(b.dataset.k).catch(handleErr));
  };
  $('#c-search').oninput = (e) => { custSearch = e.target.value; draw(); };
  draw();
}
async function openCustomer(key) {
  const c = S.customers[key] || { name: key, phone: '', notes: '' };
  const sheet = $('#sheet');
  sheet.innerHTML = `<div class="sheet-head"><button class="btn" id="cu-back">Back</button><h2>${esc(c.name)}</h2><span style="width:64px"></span></div>
    <div class="sheet-body" id="cu-body"><div class="spinner"></div></div>`;
  sheet.hidden = false; sheet.scrollTop = 0; document.body.style.overflow = 'hidden';
  const close = () => { sheet.hidden = true; sheet.innerHTML = ''; document.body.style.overflow = ''; renderCustomers(); };
  $('#cu-back').onclick = close;
  const evs = (await listEvents(workCalId(), HISTORY_START, addDays(new Date(), 400),
    '&privateExtendedProperty=' + encodeURIComponent('gbCust=' + key)))
    .map((e) => normEvent(e, workCalId())).filter((e) => e.work);
  const past = evs.filter((e) => e.start <= new Date());
  const total = past.reduce((a, e) => a + workTotals(e.work).total, 0);
  const prodCount = {};
  past.forEach((e) => e.work.products.forEach((p) => { if (p.name) prodCount[p.name] = (prodCount[p.name] || 0) + (num(p.qty) || 1); }));
  const topProds = Object.entries(prodCount).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const list = [...evs].reverse();
  $('#cu-body').innerHTML = `
    <div class="kpis">
      <div class="kpi"><div class="l">Visits</div><div class="v">${past.length}</div></div>
      <div class="kpi"><div class="l">Total spent</div><div class="v">${money(total)}</div></div>
      <div class="kpi"><div class="l">Average per visit</div><div class="v">${money(past.length ? total / past.length : 0)}</div></div>
      <div class="kpi"><div class="l">First visit</div><div class="v" style="font-size:16px">${past.length ? fmtShort(past[0].start) + ' ' + past[0].start.getFullYear() : '–'}</div></div>
    </div>
    <label class="field"><span>Phone</span><input id="cu-phone" type="tel" value="${esc(c.phone || '')}"></label>
    <label class="field"><span>Notes (skin type, allergies, preferences)</span><textarea id="cu-notes">${esc(c.notes || '')}</textarea></label>
    <button class="btn primary block" id="cu-book">+ Book appointment</button>
    ${topProds.length ? `<div class="section">Products bought</div><div class="card">${topProds.map(([n, q]) => `<div class="row" style="padding:4px 0"><span style="flex:1">${esc(n)}</span><b>× ${q}</b></div>`).join('')}</div>` : ''}
    <div class="section">Visits</div>
    ${list.length ? list.map((e, i) => `<button class="ev" data-i="${i}"><span class="bar" style="background:var(--accent)"></span>
      <span class="body"><div class="title">${fmtDate(e.start)}</div><div class="sub">${esc(e.work.services.map((s) => s.name).filter(Boolean).join(', ') || e.title)}${e.work.products.length ? ' + ' + e.work.products.length + ' product(s)' : ''}</div></span>
      <span class="amount">${money(workTotals(e.work).total)}</span></button>`).join('') : '<div class="empty">No visits yet.</div>'}`;
  const saveC = () => {
    if (!S.customers[key]) S.customers[key] = { name: c.name, lastVisit: null };
    S.customers[key].phone = $('#cu-phone').value.trim(); S.customers[key].notes = $('#cu-notes').value; saveSettings();
  };
  $('#cu-phone').onchange = saveC; $('#cu-notes').onchange = saveC;
  $('#cu-book').onclick = () => { saveC(); openEditor(null, { work: true, customer: c.name, phone: $('#cu-phone').value.trim(), date: ymd(new Date()) }); };
  $$('#cu-body .ev').forEach((b) => b.onclick = () => openEditor(list[+b.dataset.i]));
}

/* ---------- Reports ---------- */
let rep = { from: null, to: null, preset: 'thisMonth', data: null };
function presetRange(p) {
  const n = new Date();
  if (p === 'thisMonth') return [new Date(n.getFullYear(), n.getMonth(), 1), new Date(n.getFullYear(), n.getMonth() + 1, 0)];
  if (p === 'lastMonth') return [new Date(n.getFullYear(), n.getMonth() - 1, 1), new Date(n.getFullYear(), n.getMonth(), 0)];
  if (p === 'thisYear') return [new Date(n.getFullYear(), 0, 1), new Date(n.getFullYear(), 11, 31)];
  if (p === 'last30') return [addDays(n, -29), n];
  return null;
}
function renderReports() {
  if (!rep.from) { const [a, b] = presetRange('thisMonth'); rep.from = ymd(a); rep.to = ymd(b); }
  const view = $('#view');
  const presets = [['thisMonth', 'This month'], ['lastMonth', 'Last month'], ['last30', 'Last 30 days'], ['thisYear', 'This year']];
  view.innerHTML = `<h1 class="page-title">Reports</h1>
    <div class="row wrap" style="margin-bottom:12px">${presets.map(([k, l]) => `<button class="chip${rep.preset === k ? ' on' : ''}" data-p="${k}">${l}</button>`).join('')}</div>
    <div class="two">
      <label class="field"><span>From</span><input type="date" id="r-from" value="${rep.from}"></label>
      <label class="field"><span>To</span><input type="date" id="r-to" value="${rep.to}"></label>
    </div>
    <button class="btn primary block big" id="r-go" style="max-width:none">Generate report</button>
    <div id="r-out" style="margin-top:16px"></div>`;
  $$('[data-p]', view).forEach((b) => b.onclick = () => {
    rep.preset = b.dataset.p; const [a, c] = presetRange(rep.preset); rep.from = ymd(a); rep.to = ymd(c); rep.data = null; renderReports();
  });
  $('#r-from').onchange = (e) => { rep.from = e.target.value; rep.preset = ''; rep.data = null; $$('[data-p]').forEach((b) => b.classList.remove('on')); };
  $('#r-to').onchange = (e) => { rep.to = e.target.value; rep.preset = ''; rep.data = null; $$('[data-p]').forEach((b) => b.classList.remove('on')); };
  $('#r-go').onclick = () => runReport().catch(handleErr);
  if (rep.data) drawReport(rep.data);
}
async function runReport() {
  if (!rep.from || !rep.to || rep.to < rep.from) { toast('Please choose a valid date range'); return; }
  $('#r-out').innerHTML = '<div class="spinner"></div>';
  const start = parseYmd(rep.from), end = addDays(parseYmd(rep.to), 1);
  const all = (await listEvents(workCalId(), HISTORY_START, end, '&privateExtendedProperty=' + encodeURIComponent('gbWork=1')))
    .map((e) => normEvent(e, workCalId())).filter((e) => e.work);
  rep.data = computeReport(all, start, end);
  drawReport(rep.data);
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
  const W = 340, H = 170, pl = 6, pr = 6, pt = 14, pb = 22;
  const n = R.buckets.length || 1, max = Math.max(1, ...R.buckets.map((b) => b.v));
  const bw = (W - pl - pr) / n, gap = Math.min(4, bw * 0.25);
  const lblEvery = Math.ceil(n / 7);
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Income chart">`;
  s += `<line x1="${pl}" x2="${W - pr}" y1="${H - pb}" y2="${H - pb}" stroke="#eee2df"/>`;
  R.buckets.forEach((b, i) => {
    const h = (b.v / max) * (H - pt - pb), x = pl + i * bw + gap / 2, y = H - pb - h;
    if (b.v > 0) s += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(1, bw - gap).toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="#b85c74"><title>${esc(bucketLabel(b, R.mode))}: ${money(b.v)}</title></rect>`;
    if (i % lblEvery === 0) s += `<text x="${(x + (bw - gap) / 2).toFixed(1)}" y="${H - 6}" font-size="9" text-anchor="middle" fill="#8a7b80">${esc(bucketLabel(b, R.mode, true))}</text>`;
  });
  s += `<text x="${pl}" y="10" font-size="9" fill="#8a7b80">Peak ${money(max)}</text></svg>`;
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
  const view = $('#view');
  const writable = cals.filter((c) => c.writable);
  const itemList = (key) => S[key].length ? S[key].map((p, i) => `<div class="list-item"><span style="flex:1">${esc(p.name)}${p.lastPrice != null ? `<div class="muted small">Last price ${money(p.lastPrice)}</div>` : ''}</span>
    <button class="x-btn" data-del="${key}" data-i="${i}" aria-label="Remove">×</button></div>`).join('') : '<div class="muted small" style="padding:8px 0">None yet. They’re added automatically when you save appointments.</div>';
  view.innerHTML = `<h1 class="page-title">Settings</h1>
    <div class="card"><div class="muted small">Signed in as</div><b>${esc(store.get('email', ''))}</b>
      <button class="btn block" id="s-out" style="margin-top:10px">Sign out</button></div>

    <div class="section">Calendars to show</div>
    <div class="card" style="padding:4px 12px">${cals.map((c) => `<label class="list-item"><span class="dot" style="background:${esc(c.color)};width:12px;height:12px"></span>
      <span style="flex:1">${esc(c.name)}${c.primary ? ' <span class="muted small">(main)</span>' : ''}</span>
      <input type="checkbox" data-cal="${esc(c.id)}" ${visibleCalIds().includes(c.id) ? 'checked' : ''} ${c.id === workCalId() ? 'disabled' : ''} style="width:22px;height:22px"></label>`).join('') || '<div class="empty">No calendars found.</div>'}</div>

    <label class="field"><span>Save client appointments to</span><select id="s-work">${writable.map((c) => `<option value="${esc(c.id)}"${c.id === workCalId() ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
    <label class="field"><span>Default reminder for new events</span><select id="s-rem">${REMINDERS.map(([v, l]) => `<option value="${v}"${S.reminder === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>

    <div class="section">Saved services</div>
    <div class="card" style="padding:4px 12px">${itemList('services')}</div>
    <div class="row"><input class="search" id="s-svc" placeholder="Add a service" style="margin:0"><button class="btn" id="s-svc-add">Add</button></div>

    <div class="section" style="margin-top:20px">Saved products</div>
    <div class="card" style="padding:4px 12px">${itemList('products')}</div>
    <div class="row"><input class="search" id="s-prod" placeholder="Add a product" style="margin:0"><button class="btn" id="s-prod-add">Add</button></div>

    <div class="section" style="margin-top:20px">Maintenance</div>
    <button class="btn block" id="s-rebuild">Rebuild customer list from calendar</button>
    <p class="muted small" style="margin-top:16px">S_Cal keeps everything in your own Google account: appointments in Google Calendar, and saved lists in a hidden Google Drive folder.</p>`;
  $('#s-out').onclick = signOut;
  $$('[data-cal]', view).forEach((cb) => cb.onchange = () => {
    const set = new Set(S.visibleCals || []); cb.checked ? set.add(cb.dataset.cal) : set.delete(cb.dataset.cal);
    S.visibleCals = [...set]; saveSettings(); invalidateCache();
  });
  $('#s-work').onchange = (e) => { S.workCal = e.target.value; saveSettings(); invalidateCache(); renderSettings(); };
  $('#s-rem').onchange = (e) => { S.reminder = Number(e.target.value); saveSettings(); toast('Saved'); };
  $$('[data-del]', view).forEach((b) => b.onclick = () => { S[b.dataset.del].splice(+b.dataset.i, 1); saveSettings(); renderSettings(); });
  const adder = (inp, key) => () => { const v = $(inp).value.trim(); if (!v) return; rememberItem(key, v, null); saveSettings(); renderSettings(); };
  $('#s-svc-add').onclick = adder('#s-svc', 'services');
  $('#s-prod-add').onclick = adder('#s-prod', 'products');
  $('#s-rebuild').onclick = () => rebuildCustomers().catch(handleErr);
}
async function rebuildCustomers() {
  toast('Scanning calendar…');
  const evs = (await listEvents(workCalId(), HISTORY_START, addDays(new Date(), 400), '&privateExtendedProperty=' + encodeURIComponent('gbWork=1')))
    .map((e) => normEvent(e, workCalId())).filter((e) => e.work && e.work.customer);
  evs.forEach((e) => {
    rememberCustomer(e.work.customer, e.work.phone, e.start <= new Date() ? ymd(e.start) : null);
    e.work.services.forEach((s) => rememberItem('services', s.name, null));
    e.work.products.forEach((p) => rememberItem('products', p.name, null));
  });
  saveSettings(); toast(`Done: ${Object.keys(S.customers).length} customers`); renderSettings();
}

/* ---------- Boot ---------- */
async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  const ret = handleAuthReturn();
  if (!configured()) return showLogin();
  if (ret && ret.error) {
    const quiet = ['interaction_required', 'login_required', 'consent_required', 'account_selection_required'].includes(ret.error);
    return showLogin(quiet ? '' : (ret.error === 'access_denied' ? 'Sign-in was cancelled.' : 'Sign-in failed (' + ret.error + '). Please try again.'));
  }
  if (!tokenValid()) { if (store.get('email')) return reauth(); return showLogin(); }
  showApp();
  switchTab('calendar');
  try {
    if (!store.get('email')) { const u = await api('https://www.googleapis.com/oauth2/v3/userinfo'); store.set('email', u.email); }
    await Promise.all([loadCalendars(), loadSettings()]);
    invalidateCache();
    if (!editor) render();
    await restoreDraft();
  } catch (e) { handleErr(e); }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || $('#shell').hidden) return;
  if (!tokenValid(5 * 60000)) { if (!editor) reauth(); return; }
  if (!editor && tab === 'calendar') { invalidateCache(); render(); }
});
boot();
