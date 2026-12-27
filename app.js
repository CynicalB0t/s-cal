'use strict';
/* S_Cal: calendar + income tracker for a home facial business.
   Data lives in the user's own Google account:
   - events (incl. price/products/payment) in Google Calendar (private extended properties)
   - saved products, services, customers, settings in Google Drive's hidden app folder */

const CFG = window.APP_CONFIG || {};
const BASE_SCOPES = ['openid', 'email',
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/drive.appdata'];
// drive.file: only the files S_Cal itself creates (customer photos in "S_Cal Photos")
const PHOTO_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const SCOPES = [...BASE_SCOPES, PHOTO_SCOPE].join(' ');
// Backend (Cloudflare Worker). Empty = old sign-in (hourly tokens), no push reminders.
const API = String(CFG.apiBase || '').trim().replace(/\/+$/, '');
const codeFlow = () => !!API;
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
// toast('Saved') or toast('Event deleted', 6000, { label: 'Undo', fn: () => ... })
function toast(msg, ms = 2600, action) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(msg)}</span>${action ? `<button class="toast-btn">${esc(action.label)}</button>` : ''}`;
  t.classList.toggle('has-action', !!action);
  t.classList.add('show');
  if (action) $('.toast-btn', t).onclick = () => { clearTimeout(toastT); t.classList.remove('show', 'has-action'); action.fn(); };
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show', 'has-action'), ms);
}
class AuthPending extends Error {}
function handleErr(e) {
  if (e instanceof AuthPending || (e && e.shown)) return;
  console.error(e);
  const offline = navigator.onLine === false || e instanceof TypeError;
  if (!offline) logError(e);
  toast(offline ? 'Can’t reach Google. Check your internet connection.' : 'Something went wrong: ' + (e.message || e), 4000);
}

/* ---------- Quiet error log (Drive app folder: errors.json) ---------- */
const APP_VERSION = 14;
const ERR_MAX = 200;
// Never keep sign-in tokens, e-mail addresses or long numbers (phones) in the log
const scrub = (s) => String(s ?? '').slice(0, 1500)
  .replace(/ya29\.[\w.-]+/g, '[token]').replace(/(access_token|token|Bearer)([=: ]+)[\w.-]+/gi, '$1$2[hidden]')
  .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]').replace(/\+?\d[\d \-]{6,}\d/g, '[number]')
  .replace(/\?([^\s)]*)/g, (m, q) => (/^v=\d+(:\d+)*$/.test(q) || !q.includes('=') ? m : '?…'));
function viewName() { try { return tab + (tab === 'calendar' ? '/' + calView : ''); } catch { return ''; } }
function logError(e, kind = 'error') {
  try {
    if (e instanceof AuthPending) return;
    const msg = scrub(e && e.message ? e.message : e);
    if (!msg || /ResizeObserver loop/.test(msg)) return;
    const q = store.get('errq', []);
    const last = q[q.length - 1];
    if (last && last.message === msg && Date.now() - Date.parse(last.time) < 5000) return; // same error repeating
    const entry = { time: new Date().toISOString(), kind, message: msg, stack: scrub(e && e.stack ? e.stack : '').slice(0, 1200),
      version: APP_VERSION, view: viewName() };
    q.push(entry); store.set('errq', q.slice(-50));
    const recent = store.get('errRecent', []); recent.push(entry); store.set('errRecent', recent.slice(-20));
    clearTimeout(logError.t); logError.t = setTimeout(flushErrors, 8000);
  } catch { /* logging must never break the app */ }
}
let flushing = false;
async function flushErrors() {
  const q = store.get('errq', []);
  if (!q.length || flushing || !tokenValid() || navigator.onLine === false) return;
  flushing = true;
  try {
    let id = store.get('errFileId', null), list = [];
    if (!id) {
      const r = await api(`${DRIVE}/files?spaces=appDataFolder&q=${encodeURIComponent("name='errors.json'")}&fields=files(id)`);
      id = r.files && r.files.length ? r.files[0].id : null;
    }
    if (id) {
      try { const d = await api(`${DRIVE}/files/${id}?alt=media`); list = Array.isArray(d) ? d : JSON.parse(d || '[]'); }
      catch (e) { if (e.status === 404) id = null; else throw e; }
    }
    const sent = q.length;
    const body = JSON.stringify(list.concat(q).slice(-ERR_MAX));
    if (id) await api(`${DRIVE_UP}/files/${id}?uploadType=media`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body });
    else {
      const b = 'gbe' + Date.now();
      const mp = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` + JSON.stringify({ name: 'errors.json', parents: ['appDataFolder'] }) +
        `\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${b}--`;
      id = (await api(`${DRIVE_UP}/files?uploadType=multipart&fields=id`, { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body: mp })).id;
    }
    store.set('errFileId', id);
    store.set('errq', store.get('errq', []).slice(sent));
  } catch { /* try again later */ } finally { flushing = false; }
}
window.addEventListener('error', (ev) => logError(ev.error || ev.message, 'error'));
window.addEventListener('unhandledrejection', (ev) => logError(ev.reason, 'promise'));

/* ---------- Text size & high contrast (per device, also saved with her settings) ---------- */
const TEXT_SIZES = [['large', 'Large', 20], ['xl', 'Extra large', 23], ['huge', 'Huge', 26]];
// iPhone's own Settings > Display > Text Size (Dynamic Type), where the browser exposes it
function iosTextSize() {
  try {
    if (!window.CSS || !CSS.supports('font', '-apple-system-body')) return 'large';
    const p = document.createElement('span'); p.style.font = '-apple-system-body'; p.style.position = 'absolute'; p.textContent = 'x';
    document.body.appendChild(p); const px = parseFloat(getComputedStyle(p).fontSize); p.remove();
    const r = px / 17;
    return r >= 1.3 ? 'huge' : r >= 1.1 ? 'xl' : 'large';
  } catch { return 'large'; }
}
function displayPrefs() {
  const d = store.get('display', null) || {};
  return {
    textSize: TEXT_SIZES.some((t) => t[0] === d.textSize) ? d.textSize : iosTextSize(),
    contrast: typeof d.contrast === 'boolean' ? d.contrast : !!(window.matchMedia && matchMedia('(prefers-contrast: more)').matches)
  };
}
let HOUR_H = 68;
function applyDisplay() {
  const d = displayPrefs(), h = document.documentElement;
  TEXT_SIZES.forEach(([k]) => h.classList.toggle('ts-' + k, d.textSize === k && k !== 'large'));
  h.classList.toggle('hc', d.contrast);
  const px = (TEXT_SIZES.find((t) => t[0] === d.textSize) || TEXT_SIZES[0])[2];
  HOUR_H = Math.round(68 * px / 20);
  return d;
}
function setDisplay(patch) {
  const d = { ...displayPrefs(), ...patch };
  store.set('display', d);
  S.display = d; saveSettings();
  applyDisplay();
}

/* ---------- Google sign-in (OAuth redirect flow, works in iPhone home-screen apps) ----------
   Two modes:
   - apiBase set (config.js): authorization-code flow with PKCE. The Worker keeps the refresh token,
     the app holds a session id ('sid') and gets fresh hourly tokens from /auth/refresh with no redirect.
   - apiBase empty: the older implicit flow (hourly tokens, silent prompt=none redirect to renew). */
const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, '');
const configured = () => CFG.clientId && !/PASTE/.test(CFG.clientId);
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const MIGRATE_MSG = 'S_Cal has been updated. Please tap “Sign in with Google” once more, so you stay signed in from now on.';
const WORKER_MSG = {
  rate_limited: 'Too many tries. Please wait a minute and try again.',
  google_unavailable: 'Google is not responding right now. Please try again in a minute.',
  server_error: 'The S_Cal server had a problem. Please try again in a minute.'
};
async function worker(path, body) {
  const res = await fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  let j = {}; try { j = await res.json(); } catch { /* ignore */ }
  if (!res.ok) { const e = new Error(WORKER_MSG[j.error] || j.error || 'Error ' + res.status); e.status = res.status; e.code = j.error; throw e; }
  return j;
}
const grantedScopes = () => store.get('scopes', null);
const hasPhotoScope = () => String(grantedScopes() || '').includes(PHOTO_SCOPE);
function setScopes(s) { if (typeof s === 'string' && s) store.set('scopes', s); }

async function startAuth(silent, opts = {}) {
  saveDraftIfOpen();
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  store.set('state', state);
  const hint = store.get('email');
  const p = new URLSearchParams({ client_id: CFG.clientId, redirect_uri: redirectUri(), include_granted_scopes: 'true', state });
  if (hint) p.set('login_hint', hint);
  if (codeFlow()) {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));            // PKCE
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    store.set('pkce', verifier);                                                     // localStorage survives the redirect
    p.set('response_type', 'code'); p.set('scope', SCOPES); p.set('access_type', 'offline');
    p.set('code_challenge', challenge); p.set('code_challenge_method', 'S256');
    // A first sign-in on this phone must show consent, or Google may not issue a refresh token
    p.set('prompt', opts.consent || !store.get('sid') ? 'consent' : 'select_account');
  } else {
    p.set('response_type', 'token');
    // Silent renewals ask only for what she already granted (include_granted_scopes adds the rest back)
    p.set('scope', silent ? BASE_SCOPES.join(' ') : SCOPES);
    if (silent) { p.set('prompt', 'none'); store.set('silentTs', Date.now()); }
    else if (opts.consent) p.set('prompt', 'consent');
    else if (!hint) p.set('prompt', 'select_account');
  }
  location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + p.toString();
}
// Implicit flow: Google returns #access_token=…
function handleAuthReturn() {
  if (!location.hash || location.hash.length < 2) return null;
  const h = new URLSearchParams(location.hash.slice(1));
  if (!h.has('access_token') && !h.has('error')) return null;
  history.replaceState(null, '', location.pathname + location.search);
  const expected = store.get('state'); store.del('state');
  if (h.get('error')) return { error: h.get('error') };
  if (!expected || h.get('state') !== expected) return { error: 'state_mismatch' };
  if (codeFlow()) return null;   // an old-style reply that arrived after the switch-over: ignore it
  store.set('token', { t: h.get('access_token'), exp: Date.now() + (Number(h.get('expires_in')) || 3600) * 1000 });
  setScopes(h.get('scope'));
  return { ok: true };
}
// Code flow: Google returns ?code=…&state=… in the query
async function handleCodeReturn() {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return null;
  const code = q.get('code'), err = q.get('error'), gotState = q.get('state');
  ['code', 'state', 'scope', 'authuser', 'prompt', 'hd', 'error', 'error_description', 'iss'].forEach((k) => q.delete(k));
  history.replaceState(null, '', redirectUri() + (q.toString() ? '?' + q : ''));
  const expected = store.get('state'), verifier = store.get('pkce');
  store.del('state'); store.del('pkce');
  if (err) return { error: err };
  if (!expected || gotState !== expected) return { error: 'state_mismatch' };
  try {
    const r = await worker('/auth/exchange', { code, redirect_uri: redirectUri(), code_verifier: verifier });
    store.set('sid', r.sid);
    if (r.email) store.set('email', r.email);
    store.set('token', { t: r.access_token, exp: Date.now() + (Number(r.expires_in) || 3600) * 1000 });
    setScopes(r.scope);
    store.del('silentTs');
    return { ok: true };
  } catch (e) {
    if (e.code === 'consent_required') { await startAuth(false, { consent: true }); return { pending: true }; }
    return { error: e.code || (e instanceof TypeError ? 'offline' : 'exchange_failed') };
  }
}
const tokenValid = (margin = 60000) => { const t = store.get('token'); return t && t.exp - margin > Date.now() ? t.t : null; };
// Code flow: one refresh at a time, shared by every caller
let refreshing = null;
function refreshToken() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const sid = store.get('sid');
    if (!sid) { saveDraftIfOpen(); showLogin(store.get('email') ? MIGRATE_MSG : ''); throw new AuthPending(); }
    try {
      const r = await worker('/auth/refresh', { sid });
      store.set('token', { t: r.access_token, exp: Date.now() + (Number(r.expires_in) || 3600) * 1000 });
      setScopes(r.scope);
      return r.access_token;
    } catch (e) {
      if (e.status === 401) { store.del('sid'); store.del('token'); saveDraftIfOpen(); showLogin('Please sign in again.'); throw new AuthPending(); }
      throw e;   // offline / server busy: stay signed in, the caller shows the usual message
    }
  })().finally(() => { refreshing = null; });
  return refreshing;
}
const getToken = (margin = 60000) => Promise.resolve(tokenValid(margin) || refreshToken());
function reauth() {
  saveDraftIfOpen();
  if (codeFlow()) { refreshToken().catch(handleErr); return; }
  const last = store.get('silentTs', 0);
  if (store.get('email') && Date.now() - last > 60000) startAuth(true);
  else showLogin('Please sign in again.');
}
async function api(url, opts = {}, retried) {
  let tok;
  if (codeFlow()) tok = await getToken();
  else { tok = tokenValid(0); if (!tok) { reauth(); throw new AuthPending(); } }
  const headers = { Authorization: 'Bearer ' + tok, ...(opts.headers || {}) };
  let body = opts.body;
  if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json); }
  const res = await fetch(url, { method: opts.method || 'GET', headers, body });
  if (res.status === 401) {
    store.del('token');
    if (codeFlow()) {
      if (!retried) return api(url, opts, true);   // token ended early: get a fresh one once
      saveDraftIfOpen(); showLogin('Please sign in again.'); throw new AuthPending();
    }
    reauth(); throw new AuthPending();
  }
  if (!res.ok) {
    let msg = 'Error ' + res.status, reason = '';
    try { const j = await res.json(); msg = (j.error && (j.error.message || j.error)) || msg; reason = (j.error && j.error.errors && j.error.errors[0] && j.error.errors[0].reason) || ''; } catch { /* ignore */ }
    const err = new Error(msg); err.status = res.status;
    if (res.status === 403 && /insufficient|scope/i.test(msg + ' ' + reason)) err.scope = true;
    throw err;
  }
  if (res.status === 204) return null;
  if (opts.as === 'blob') return res.blob();
  const ct = res.headers.get('content-type') || '';
  return ct.includes('json') ? res.json() : res.text();
}
function showLogin(msg = '') {
  $('#shell').hidden = true; $('#sheets').innerHTML = ''; sheets.length = 0; editor = null;
  document.body.classList.remove('noscroll');
  $('#login').hidden = false;
  $('#login-msg').textContent = msg;
  $('#login-msg').classList.toggle('info', msg === MIGRATE_MSG);
  const btn = $('#login-btn');
  if (!configured()) {
    $('#login-msg').textContent = 'Setup not finished: the Google Client ID has not been added to config.js yet.';
    btn.disabled = true;
  }
  btn.onclick = () => startAuth(false).catch(handleErr);
}
const LOCAL_KEYS = ['token', 'sid', 'email', 'scopes', 'settings', 'settingsFileId', 'cals', 'draft', 'silentTs', 'evc', 'pushOn', 'pendingOpen', 'photoCounts'];
async function signOut() {
  if (!confirm('Sign out of S_Cal?')) return;
  if (codeFlow()) {
    try { const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration(); const s = reg && reg.pushManager && await reg.pushManager.getSubscription(); if (s) await s.unsubscribe(); } catch { /* ignore */ }
    const sid = store.get('sid');
    // The Worker also removes the push subscription, and revokes Google access if no other phone uses it
    if (sid) { try { await worker('/auth/logout', { sid }); } catch { /* offline: the session just expires */ } }
  } else {
    const t = store.get('token');
    if (t) { try { await fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(t.t), { method: 'POST' }); } catch { /* ignore */ } }
  }
  LOCAL_KEYS.forEach(store.del);
  location.reload();
}

/* ---------- Settings (Google Drive hidden app folder) ---------- */
const defaultSettings = () => ({ products: [], services: [], customers: {}, visibleCals: null, workCal: null, reminder: 60, display: null });
// Saved services/products are editable presets: { name, price, duration (services, minutes), lastPrice }
function migrateSettings() {
  ['services', 'products'].forEach((k) => {
    if (!Array.isArray(S[k])) S[k] = [];
    S[k] = S[k].filter((x) => x && String(x.name || '').trim()).map((x) => {
      const o = { name: String(x.name).trim(), price: x.price !== undefined && x.price !== '' ? x.price : (x.lastPrice ?? null), lastPrice: x.lastPrice ?? null };
      if (o.price != null) o.price = num(o.price);
      if (k === 'services') o.duration = Number(x.duration) > 0 ? Math.round(Number(x.duration)) : 60;
      return o;
    });
  });
  if (!S.customers || typeof S.customers !== 'object') S.customers = {};
}
let S = Object.assign(defaultSettings(), store.get('settings', {}));
migrateSettings();
let settingsFileId = store.get('settingsFileId', null);
let saveT;

async function loadSettings() {
  const apply = (data) => {
    const obj = typeof data === 'string' ? JSON.parse(data || '{}') : (data || {});
    S = Object.assign(defaultSettings(), obj);
    migrateSettings();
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
  const has = price !== '' && price != null;
  if (found) { if (has) { found.lastPrice = num(price); if (found.price == null) found.price = num(price); } }
  else {   // new names are added to the end of her presets list
    const o = { name, price: has ? num(price) : null, lastPrice: has ? num(price) : null };
    if (listName === 'services') o.duration = 60;
    list.push(o);
  }
}
const isDeletedCust = (k) => !!(S.deletedCustomers && S.deletedCustomers[k]);
const findPreset = (listName, name) => { const n = String(name || '').trim().toLowerCase(); return n ? S[listName].find((x) => x.name.toLowerCase() === n) : null; };
function rememberCustomer(name, phone, visit) {
  const key = custKey(name); if (!key) return;
  if (S.deletedCustomers && S.deletedCustomers[key]) delete S.deletedCustomers[key];   // booked again → back in the list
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
const EV_FIELDS = '&fields=' + encodeURIComponent('nextPageToken,items(id,summary,description,location,start,end,colorId,recurringEventId,originalStartTime,reminders,extendedProperties)');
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
    recurring: !!e.recurringEventId, seriesId: e.recurringEventId || null, writable: calById(calId).writable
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
      // Older appointments have no Paid flag: treat them as paid if a payment method was recorded
      paid: typeof w.paid === 'boolean' ? w.paid : !!w.payment,
      services: Array.isArray(w.services) ? w.services : [],
      products: Array.isArray(w.products) ? w.products : [],
      packageId: typeof w.packageId === 'string' ? w.packageId : ''
    };
  } catch { return { customer: '', phone: '', payment: '', paid: false, services: [], products: [], packageId: '' }; }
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
  if (w.packageId) { const pk = findPackage(w.packageId); L.push('Paid with package' + (pk ? ': ' + pk.pkg.name : '')); }
  if (w.payment) L.push('Payment: ' + w.payment);
  L.push('Total: ' + money(t.total) + (w.paid ? ' (paid)' : ' (not paid yet)'));
  return L.join('\n');
}
// Unpaid = a client appointment that has finished but is not marked as paid
const isUnpaid = (ev, now = new Date()) => !!(ev.work && !ev.work.paid && ev.end <= now && workTotals(ev.work).total > 0);
const unpaidBadge = '<span class="badge-unpaid">Unpaid</span>';
function invalidateCache() {
  monthCache.forEach((v, k) => staleMonths.set(k, v));
  monthCache.clear(); inflight.clear(); cacheGen++;
  workHist = null;
  if (rep.data) { rep.data = null; rep.auto = true; }
}


/* ================= Apple Calendar style UI ================= */
const CLIENT_COLOR = '#c2185b';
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
// Colours are shown as stripes / dots next to black text. Pale ones (Banana, pastel calendar
// colours) are darkened until they stand out against white (at least 3:1, WCAG non-text contrast).
function lum(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim()); if (!m) return null;
  const v = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
}
const strongCache = {};
function strong(hex, min = 3) {
  const k = hex + min; if (strongCache[k]) return strongCache[k];
  let m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim()); if (!m) return hex;
  let rgb = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)), out = '#' + m[1].toLowerCase();
  for (let i = 0; i < 40 && 1.05 / (lum(out) + 0.05) < min; i++) {
    rgb = rgb.map((c) => Math.round(c * 0.93));
    out = '#' + rgb.map((c) => c.toString(16).padStart(2, '0')).join('');
  }
  return (strongCache[k] = out);
}
const evColor = (ev) => { const c = chosenColor(ev); return strong(c ? GCOLORS[c][1] : defaultColor(ev)); };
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
  $('#view').innerHTML = `<div class="cal-page"><h1 class="large-title${y === today.getFullYear() ? ' red' : ''}">${y}</h1>
    <div class="year-grid">${MONTHS.map((_, m) => mini(m)).join('')}</div></div>`;
  $$('.mini').forEach((b) => b.onclick = () => { viewMonth = new Date(y, +b.dataset.m, 1); calView = 'month'; window.scrollTo(0, 0); render(); });
  onSwipe($('#view .cal-page'), (dir) => { if (dir === 'left' || dir === 'up') viewYear++; else viewYear--; renderYear(); });
}

function dayCounts(list) {
  const evN = list.length;
  const cust = new Set(list.filter((e) => e.work).map((e) => custKey(e.work.customer) || e.id)).size;
  return { evN, cust };
}
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const textSize = () => displayPrefs().textSize;
// Labels inside the small month-grid squares get shorter as the text gets bigger
function cellCounts(evN, cust) {
  if (!evN) return '';
  const ts = textSize();
  const ev = ts === 'large' && evN < 10 ? plural(evN, 'event') : `${evN} ev`;
  const cu = ts === 'huge' ? `${cust} cu` : `${cust} cust`;
  return `<span class="cnt" aria-hidden="true">${ev}</span>${cust ? `<span class="cnt cust" aria-hidden="true">${cu}</span>` : ''}`;
}
const dayLabel = (dt) => `${DAYS[dt.getDay()]} ${dt.getDate()} ${MONTHS[dt.getMonth()]}`;
const evTitle = (ev) => (ev.work ? (ev.work.customer || ev.title) : ev.title);
const svcNames = (w) => w.services.map((s) => s.name).filter(Boolean).join(', ');
function evAria(ev) {
  const time = ev.allDay ? 'all day' : `${fmtTime(ev.start)} to ${fmtTime(ev.end)}`;
  const bits = [evTitle(ev), time];
  if (ev.work) { if (svcNames(ev.work)) bits.push(svcNames(ev.work)); bits.push(money(workTotals(ev.work).total)); if (isUnpaid(ev)) bits.push('unpaid'); }
  else if (ev.location) bits.push(ev.location);
  return bits.join(', ');
}

/* ---------- "Next appointment" card (top of the current month) ---------- */
function nextAppt(now = new Date()) {
  const lim = addDays(now, 7), seen = new Set(), out = [];
  [[now.getFullYear(), now.getMonth()], [lim.getFullYear(), lim.getMonth()]].forEach(([y, m]) => {
    (peekMonth(y, m) || []).forEach((e) => { if (!seen.has(e.id) && e.work && e.end > now && e.start < lim) { seen.add(e.id); out.push(e); } });
  });
  return out.sort((a, b) => a.start - b.start)[0] || null;
}
function relWhen(ev, now = new Date()) {
  if (ev.start <= now) return `Now · until ${fmtTime(ev.end)}`;
  const t = ev.allDay ? 'all day' : fmtTime(ev.start);
  const mins = Math.round((ev.start - now) / 60000);
  if (sameDay(ev.start, now)) {
    if (mins < 60) return `Today ${t} · in ${mins} min`;
    const h = Math.floor(mins / 60), mm = mins % 60;
    return `Today ${t} · in ${h} h${mm ? ' ' + mm + ' min' : ''}`;
  }
  if (sameDay(ev.start, addDays(now, 1))) return `Tomorrow ${t}`;
  return `${DAYS[ev.start.getDay()].slice(0, 3)} ${ev.start.getDate()} ${MONTHS[ev.start.getMonth()].slice(0, 3)} ${t}`;
}
const custOf = (w) => (w && S.customers[custKey(w.customer)]) || null;
const phoneOf = (w) => (w.phone || (custOf(w) || {}).phone || '').trim();
const telHref = (p) => 'tel:' + p.replace(/[^\d+]/g, '');
function waHref(p) {
  let d = p.replace(/\D/g, '');
  if (!p.trim().startsWith('+') && d.length === 8) d = '65' + d;   // Singapore number without country code
  return 'https://wa.me/' + d;
}
const IC_PHONE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/></svg>';
const IC_WA = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l1.3-4A8 8 0 1 1 8 18.7z"/><path d="M9 9.5c.3 2.3 2.2 4.2 4.5 4.5l1-1.2 1.8.8-.4 1.6c-3.5.3-7.2-3.4-6.9-6.9l1.6-.4.8 1.8z"/></svg>';
function nextCardHtml() {
  const ev = nextAppt();
  if (!ev) return '<div id="next-card" hidden></div>';
  const w = ev.work, ph = phoneOf(w), imp = (custOf(w) || {}).important;
  const when = relWhen(ev);
  return `<section id="next-card" class="next-card" style="--c:${esc(evColor(ev))}" aria-label="Next appointment">
    <button class="nc-main" id="nc-open" aria-label="Next appointment: ${esc(evTitle(ev))}, ${esc(when)}${svcNames(w) ? ', ' + esc(svcNames(w)) : ''}. Open details">
      <span class="nc-label">NEXT APPOINTMENT</span>
      <span class="nc-when">${esc(when)}</span>
      <span class="nc-name">${esc(evTitle(ev))}</span>
      ${svcNames(w) ? `<span class="nc-svc">${esc(svcNames(w))}</span>` : ''}
      ${imp ? `<span class="nc-imp">⚠ ${esc(imp)}</span>` : ''}
      ${w.packageId ? nextPkgHtml(w.packageId) : ''}
      ${ph ? `<span class="nc-phone">${esc(ph)}</span>` : ''}
    </button>
    ${ph ? `<div class="nc-btns"><a class="nc-call" href="${esc(telHref(ph))}" aria-label="Call ${esc(evTitle(ev))}">${IC_PHONE}Call</a>
      <a class="nc-wa" href="${esc(waHref(ph))}" target="_blank" rel="noopener" aria-label="WhatsApp ${esc(evTitle(ev))}">${IC_WA}WhatsApp</a></div>` : ''}
  </section>`;
}
let nextPkgLoading = false;
function nextPkgHtml(id) {
  if (!pkgUse && !nextPkgLoading) { nextPkgLoading = true; workEvents().then(() => refreshNextCard()).catch(() => {}).finally(() => { nextPkgLoading = false; }); }
  const f = findPackage(id), st = f && pkgStatus(f.pkg);
  return `<span class="nc-pkg${st && st.warn ? ' warn' : ''}">${st && st.warn ? '⚠ ' : ''}Package: ${esc(pkgLine(id))}</span>`;
}
function bindNextCard() {
  const b = $('#nc-open'); if (!b) return;
  b.onclick = () => { const ev = nextAppt(); if (ev) openDetails(ev); };
}
function refreshNextCard() {
  const el = $('#next-card'); if (!el) return;
  const html = nextCardHtml();
  if (el.outerHTML.replace(/\s+/g, ' ') === html.replace(/\s+/g, ' ')) return;
  el.outerHTML = html; bindNextCard();
}
setInterval(() => {
  if (document.visibilityState === 'visible' && typeof tab !== 'undefined' && tab === 'calendar' && calView === 'month') refreshNextCard();
}, 60000);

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
  const now0 = new Date(), cur = y === now0.getFullYear() && m === now0.getMonth();
  draw(shown || [], !shown);
  if (cur) {   // the next 7 days may run into next month
    const lim = addDays(now0, 7);
    if (lim.getMonth() !== m) getMonthEvents(lim.getFullYear(), lim.getMonth()).then(() => { if (seq === renderSeq) refreshNextCard(); }).catch(() => {});
  }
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
    const sel = ymd(selDate);
    let cells = '';
    for (let i = 0; i < first.getDay(); i++) cells += '<div class="mday empty" aria-hidden="true"></div>';
    for (let d = 1; d <= n; d++) {
      const dt = new Date(y, m, d), k = ymd(dt), list = map[k] || [];
      const { evN, cust } = dayCounts(list);
      const aria = `${dayLabel(dt)}, ${evN ? plural(evN, 'event') : 'no events'}${cust ? ', ' + plural(cust, 'customer') : ''}${k === today ? ', today' : ''}${k === sel ? ', selected. Tap again to open the day' : ''}`;
      cells += `<button class="mday${k === today ? ' today' : ''}${k === sel ? ' sel' : ''}" data-d="${k}" aria-label="${esc(aria)}"${k === today ? ' aria-current="date"' : ''} aria-pressed="${k === sel}">
        <span class="n" aria-hidden="true">${d}</span>${cellCounts(evN, cust)}</button>`;
    }
    const dayEvs = map[sel] || [];
    const { evN, cust } = dayCounts(dayEvs);
    const income = dayEvs.filter((e) => e.work).reduce((a, e) => a + workTotals(e.work).total, 0);
    const html = `<div class="cal-page">
      ${cur ? nextCardHtml() : ''}
      <div class="month-sticky"><h1 class="large-title${cur ? ' red' : ''}">${MONTHS[m]}</h1>
      <div class="dow-row" aria-hidden="true">${DOW1.map((d, i) => `<span class="${i === 0 || i === 6 ? 'wkend' : ''}">${d}</span>`).join('')}</div></div>
      <div class="month-grid" id="mgrid" role="group" aria-label="${MONTHS[m]} ${y}">${cells}</div>
      <div class="list-day-head"><h2>${longDate(selDate)}</h2>
        <span class="muted small">${evN ? plural(evN, 'event') : ''}${cust ? ` · ${plural(cust, 'customer')}` : ''}${income ? ` · ${money(income)}` : ''}</span></div>
      ${failed ? loadErrorHtml : loading ? '<div class="spinner" role="status" aria-label="Loading"></div>' : listRows(dayEvs)}
      <div class="hint-line">Tap a selected day again to open it</div>
      </div>`;
    if (html === lastHtml) return; // nothing changed: avoid flicker
    lastHtml = html;
    $('#view').innerHTML = html;
    bindRetry(); bindNextCard();
    $$('.mday[data-d]').forEach((b) => b.onclick = () => {
      if (b.dataset.d === ymd(selDate)) { calView = 'day'; dayScrolled = null; window.scrollTo(0, 0); render(); return; }
      selDate = parseYmd(b.dataset.d); draw(evs, loading, failed);
      const nb = $(`.mday[data-d="${b.dataset.d}"]`); if (nb) nb.focus({ preventScroll: true });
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
    const sub = ev.work ? [svcNames(ev.work), ev.work.payment].filter(Boolean).join(' · ') : ev.location;
    return `<button class="lrow" data-i="${i}" aria-label="${esc(evAria(ev))}"><span class="ltime" aria-hidden="true">${time}</span><span class="lbar" style="background:${esc(evColor(ev))}"></span>
      <span class="lbody" aria-hidden="true"><span class="ltitle">${esc(evTitle(ev))}</span>${sub ? `<span class="lsub">${esc(sub)}</span>` : ''}${isUnpaid(ev) ? unpaidBadge : ''}</span>
      ${t ? `<span class="amount" aria-hidden="true">${money(t.total)}</span>` : ''}</button>`;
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
    html += `<h2 class="smonth">${MONTHS[md.getMonth()]} ${md.getFullYear()}</h2>`;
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
        return `<button class="scard" data-a="${all.length - 1}" style="--c:${esc(evColor(ev))}" aria-label="${esc(evAria(ev))}"><b>${esc(title)}</b><span>${esc(time)}${extra ? ' · ' + esc(extra) : ''}</span>${isUnpaid(ev) ? unpaidBadge : ''}</button>`;
      }).join('') : '<div class="snone">Nothing planned today</div>';
      html += `<div class="sday${isToday ? ' today' : ''}"${isToday ? ' id="s-today"' : ''}>
        <button class="sdate" data-d="${k}" aria-label="Open ${esc(dayLabel(dt))}"><span class="sdow">${DAYS[dt.getDay()].slice(0, 3)}</span><span class="snum">${d}</span></button>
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
      const n = (map[xk] || []).length;
      return `<button class="wday${xk === today ? ' today' : ''}${xk === k ? ' sel' : ''}" data-d="${xk}" aria-label="${esc(dayLabel(x) + ', ' + (n ? plural(n, 'event') : 'no events') + (xk === today ? ', today' : ''))}" aria-pressed="${xk === k}"><span class="n" aria-hidden="true">${x.getDate()}</span>${n ? '<i></i>' : '<i class="none"></i>'}</button>`;
    }).join('');
    const dayEvs = map[k] || [];
    const income = dayEvs.filter((e) => e.work).reduce((a, e) => a + workTotals(e.work).total, 0);
    const html = `<div class="cal-page day-page">
      <div class="day-sticky">
        <div class="dow-row" aria-hidden="true">${DOW1.map((x, i) => `<span class="${i === 0 || i === 6 ? 'wkend' : ''}">${x}</span>`).join('')}</div>
        <div class="week-strip" id="wstrip" role="group" aria-label="Week">${strip}</div>
        <h1 class="day-title">${longDate(d)}${income ? `<span class="amount">· ${money(income)}</span>` : ''}</h1>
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
  for (let h = 0; h < 24; h++) hours += `<div class="hr" style="top:${h * HOUR_H}px" aria-hidden="true"><span>${pad(h)}:00</span></div>`;
  const blocks = items.map((it) => {
    const k = HOUR_H / 68, top = (it.s - ds) / 3600000 * HOUR_H, h = Math.max(22 * k, (it.e - it.s) / 3600000 * HOUR_H - 2);
    const ev = it.ev, c = evColor(ev), short = h < 48 * k;
    const title = ev.work ? (ev.work.customer || ev.title) : ev.title;
    const extra = ev.work ? money(workTotals(ev.work).total) + (isUnpaid(ev) ? ' · UNPAID' : '') : (ev.location || '');
    return `<button class="tev${short ? ' short' : ''}" data-i="${it.idx}" aria-label="${esc(evAria(ev))}" style="top:${top}px;height:${h}px;left:calc(${it.col} * (100% / ${it.cols}));width:calc(100% / ${it.cols} - 2px);--c:${esc(c)}">
      <b>${esc(title)}</b>${short ? ` <span>${fmtTime(ev.start)}</span>` : `<span>${fmtTime(ev.start)} – ${fmtTime(ev.end)}</span>${extra ? `<span>${esc(extra)}</span>` : ''}`}</button>`;
  }).join('');
  let nowLine = '';
  if (ymd(d) === ymd(new Date())) {
    const now = new Date(), top = (now.getHours() + now.getMinutes() / 60) * HOUR_H;
    nowLine = `<div class="now" style="top:${top}px"><span>${fmtTime(now)}</span></div>`;
  }
  return `${allDay.length ? `<div class="allday"><span class="ad-label">all-day</span><div class="ad-list">${allDay.map((ev) =>
    `<button class="adev" data-a="${evs.indexOf(ev)}" aria-label="${esc(evAria(ev))}" style="--c:${esc(evColor(ev))}">${esc(ev.work ? ev.work.customer || ev.title : ev.title)}</button>`).join('')}</div></div>` : ''}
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
const evUrlOf = (calId, id) => `${CAL}/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(id)}`;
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
  let client = '', banner = '';
  if (w) {
    const t = workTotals(w), c = custOf(w), ph = phoneOf(w);
    if (c && c.important) banner = `<div class="imp-banner" role="note"><b>⚠ Important / allergies</b><span>${esc(c.important)}</span></div>`;
    client = `<h2 class="group-label">CLIENT</h2><div class="group">
      ${c ? `<button class="row" id="d-cust"><span>Customer</span><span class="val">${esc(w.customer)}${IC.chev.replace('class="chev"', 'class="chev fwd"')}</span></button>`
        : `<div class="row"><span>Customer</span><span class="val">${esc(w.customer)}</span></div>`}
      ${ph ? `<a class="row" href="${esc(telHref(ph))}"><span>Phone</span><span class="val red">${esc(ph)}</span></a>` : ''}
      ${w.services.map((s) => `<div class="row"><span>${esc(s.name || 'Service')}</span><span class="val">${money(s.price)}</span></div>`).join('')}
      ${w.products.map((p) => { const q = p.qty === '' || p.qty == null ? 1 : num(p.qty); return `<div class="row"><span>${esc(p.name || 'Product')} <span class="muted">× ${q}</span></span><span class="val">${money(q * num(p.price))}</span></div>`; }).join('')}
      ${w.packageId ? `<div class="row"><span>Package</span><span class="val" id="d-pkg">${esc(pkgLine(w.packageId, ev.id))}</span></div>` : ''}
      <div class="row"><span>Payment</span><span class="val">${esc(w.payment || (w.packageId && !t.total ? 'Package' : 'Not recorded'))}</span></div>
      <div class="row"><b>Total</b><b class="val total">${money(t.total)}</b></div>
      ${ev.writable ? `<label class="row paid-row${w.paid ? ' on' : ''}"><span><b>Paid</b><span class="sub">${w.paid ? 'Payment received' : 'Not paid yet: tap to mark as paid'}</span></span>
        <span class="switch"><input type="checkbox" id="d-paid" ${w.paid ? 'checked' : ''}><i></i></span></label>`
        : `<div class="row"><span>Paid</span><span class="val">${w.paid ? 'Yes' : 'No'}</span></div>`}
      </div>`;
  }
  const el = pushSheet(`
    <div class="sheet-nav"><button class="nav-back" data-close>${IC.chev}<span>Back</span></button><span></span>
      ${ev.writable ? '<button class="nav-txt" id="d-edit">Edit</button>' : '<span></span>'}</div>
    <div class="sheet-body">
      ${banner}
      <div class="ev-head"><h1>${esc(evTitle(ev))}</h1>
        ${isUnpaid(ev) ? unpaidBadge : ''}
        ${w && ev.title !== autoTitle(w.customer) ? `<div class="muted">${esc(ev.title)}</div>` : ''}
        ${ev.location ? `<div class="muted">${esc(ev.location)}</div>` : ''}
        <div class="when">${when}</div>
        ${ev.recurring ? '<div class="rep-tag">🔁 Repeating event</div>' : ''}</div>
      ${client}
      ${w ? '<div id="d-photos"></div>' : ''}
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
  const cu = $('#d-cust', el); if (cu) cu.onclick = () => openCustomer(custKey(w.customer)).catch(handleErr);
  if (w && w.packageId && !pkgUse) workEvents().then(() => { const x = $('#d-pkg', el); if (x) x.textContent = pkgLine(w.packageId, ev.id); }).catch(() => {});
  if (w) drawEventPhotos(ev, el);
  const pd = $('#d-paid', el);
  if (pd) pd.onchange = () => {
    pd.disabled = true;
    setPaid(ev, pd.checked).then((nu) => {
      // redraw this sheet with the updated appointment
      const i = sheets.indexOf(el);
      if (i >= 0) { sheets.splice(i, 1); el.remove(); if (!sheets.length) document.body.classList.remove('noscroll'); }
      openDetailsInstant(nu);
    }).catch((e) => { pd.checked = !pd.checked; pd.disabled = false; handleErr(e); });
  };
}
// Re-open details without the slide-in animation (after a quick change such as Paid)
function openDetailsInstant(ev) {
  openDetails(ev);
  const el = sheets[sheets.length - 1]; el.style.transition = 'none'; el.classList.add('open');
  requestAnimationFrame(() => { el.style.transition = ''; });
}
// Write the client-appointment details (gbD...) back onto a full copy of the event
function putWork(body, w, notes) {
  const priv = { ...((body.extendedProperties && body.extendedProperties.private) || {}) };
  const col = priv.gbCol;
  Object.keys(priv).forEach((k) => { if (k.startsWith('gb')) delete priv[k]; });
  Object.assign(priv, encodeWork(w));
  if (col) priv.gbCol = col;
  body.extendedProperties = { ...(body.extendedProperties || {}), private: priv };
  body.description = (String(notes || '').trim() + MARK + workSummary(w)).trim();
  return body;
}
async function setPaid(ev, paid) {
  const url = evUrlOf(ev.calId, ev.id);
  const body = await api(url);
  const cur = normEvent(body, ev.calId);
  if (!cur.work) throw new Error('This is not a client appointment');
  const w = { ...cur.work, paid: !!paid };
  const saved = await api(url, { method: 'PUT', json: putWork(body, w, cur.notes) });
  invalidateCache(); applyLocal(ev.id, saved, ev.calId);
  toast(paid ? 'Marked as paid' : 'Marked as not paid');
  if (!sheets.length || tab !== 'calendar') render(); else renderBehind();
  return normEvent(saved, ev.calId);
}
// Refresh the page under the open sheets (so it is up to date when she goes back)
function renderBehind() { const y = window.scrollY; render(); window.scrollTo(0, y); }

function deleteEvent(ev) {
  if (ev.recurring && ev.seriesId) {
    const go = (scope) => () => deleteSeries(ev, scope).catch(handleErr);
    openMenu([['Delete this event only', () => deleteOne(ev).catch(handleErr)], ['Delete this and all following', go('following')], ['Delete all events', go('all')]],
      'This is a repeating event');
    return Promise.resolve();
  }
  return deleteOne(ev);
}
async function deleteOne(ev) {
  const url = evUrlOf(ev.calId, ev.id);
  // Keep a full copy so Undo can bring it back exactly (details, colour, reminders, guests)
  let full = ev.raw;
  try { full = await api(url); } catch (e) { if (e instanceof AuthPending) throw e; }
  await api(url, { method: 'DELETE' });
  invalidateCache(); applyLocal(ev.id, null); closeAllSheets(); render();
  toast('Event deleted', 6000, { label: 'Undo', fn: () => undoDelete(ev.calId, full).catch(handleErr) });
}
async function deleteSeries(ev, scope) {
  const mUrl = evUrlOf(ev.calId, ev.seriesId);
  const master = await api(mUrl), full = JSON.parse(JSON.stringify(master));
  const at = origStartOf(ev);
  if (scope === 'following' && at > gStart(master.start)) {
    await api(mUrl, { method: 'PUT', json: cutSeries(master, at) });
    invalidateCache(); applyLocal(ev.id, null); closeAllSheets(); render();
    toast('Deleted this and following', 6000, { label: 'Undo', fn: () => api(mUrl, { method: 'PUT', json: full }).then(() => { invalidateCache(); toast('Events restored'); render(); }).catch(handleErr) });
    return;
  }
  await api(mUrl, { method: 'DELETE' });
  invalidateCache(); applyLocal(ev.id, null); closeAllSheets(); render();
  toast('All repeats deleted', 6000, { label: 'Undo', fn: () => undoDelete(ev.calId, full).catch(handleErr) });
}
async function undoDelete(calId, full) {
  let saved;
  try {   // a deleted event (or one day of a repeating event) is restored by marking it confirmed again
    saved = await api(evUrlOf(calId, full.id), { method: 'PUT', json: { ...full, status: 'confirmed' } });
  } catch (e) {
    if (e instanceof AuthPending || full.recurringEventId) throw e;
    const copy = { ...full };
    ['id', 'etag', 'htmlLink', 'iCalUID', 'created', 'updated', 'creator', 'organizer', 'sequence', 'hangoutLink', 'conferenceData', 'status', 'kind'].forEach((k) => delete copy[k]);
    saved = await api(`${CAL}/calendars/${encodeURIComponent(calId)}/events`, { method: 'POST', json: copy });
  }
  invalidateCache(); if (saved && saved.id) applyLocal(full.id, saved, calId);
  toast('Event restored'); render();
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
    services: opts.work ? [{ name: '', price: '' }] : [], products: [], payment: '', paid: false, color: '',
    repeat: defaultRepeat(day), packageId: ''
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
    payment: w ? w.payment : '', paid: w ? !!w.paid : false, color: chosenColor(ev),
    repeat: ev.recurring ? { ...defaultRepeat(ymd(ev.start)), kind: 'loading' } : defaultRepeat(ymd(ev.start)),
    packageId: w ? w.packageId || '' : ''
  };
}
const autoTitle = (customer) => `Facial – ${customer}`.trim();

function openEditor(ev, opts) {
  const form = ev ? formFromEvent(ev) : blankForm(opts || {});
  const el = pushSheet('');
  el.classList.add('modal');
  editor = { ev: ev || null, form, el };
  drawEditor();
  if (ev && ev.recurring) loadSeriesInto(editor);
}
// A day of a repeating event: show the series' repeat rule in the editor
async function loadSeriesInto(ed) {
  try {
    const master = await api(evUrlOf(ed.ev.calId, ed.ev.seriesId));
    ed.master = master;
    const r = parseRRule(master.recurrence, master.start && master.start.date ? master.start.date : ymd(new Date(master.start.dateTime)));
    ed.form.repeat = r; ed.repeatOrig = JSON.stringify(r);
  } catch (e) {
    if (e instanceof AuthPending) return;
    ed.form.repeat = { ...defaultRepeat(ed.form.startDate), kind: 'unknown' }; ed.repeatOrig = JSON.stringify(ed.form.repeat);
  }
  if (editor === ed) drawRepeat();
}
const toMin = (t) => { const [a, b] = String(t || '0:0').split(':').map(Number); return a * 60 + b; };
const fromMin = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const MIC_TIP = '<div class="field-hint">Tip: tap the 🎤 on your keyboard to speak</div>';
function drawEditor() {
  const { ev, form: f, el } = editor;
  const writable = cals.filter((c) => c.writable);
  const remOpts = REMINDERS.map(([v, l]) => `<option value="${v}"${String(f.reminder) === String(v) ? ' selected' : ''}>${l}</option>`).join('') +
    (f.reminder === 'default' ? '<option value="default" selected>Google default</option>' : '');
  const dl = (id, list) => `<datalist id="${id}">${list.map((x) => `<option value="${esc(x.name)}">`).join('')}</datalist>`;
  const custList = Object.values(S.customers).filter((c) => c && c.name).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const sw = (id, on, label) => `<span class="switch"><input type="checkbox" id="${id}" ${on ? 'checked' : ''}${label ? ` aria-label="${label}"` : ''}><i></i></span>`;
  const chips = (key) => S[key].some((x) => x.name) ? `<div class="chips" id="${key}-chips" role="group" aria-label="Saved ${key}"><span class="chips-l">Tap to add:</span>${S[key].map((x, i) => !x.name ? '' :
    `<button class="chip" data-i="${i}">${esc(x.name)}${x.price != null ? ` <b>${money(x.price)}</b>` : ''}${key === 'services' && x.duration ? ` <span>${x.duration} min</span>` : ''}</button>`).join('')}</div>` : '';
  el.innerHTML = `
    <div class="sheet-nav"><button class="nav-txt" id="ed-cancel">Cancel</button><h1 class="sheet-title">${ev ? 'Edit Event' : (f.work ? 'New Appointment' : 'New Event')}</h1>
      <button class="nav-txt bold" id="ed-save">${ev ? 'Done' : 'Add'}</button></div>
    <div class="sheet-body">
      ${ev && ev.recurring ? '<div class="rep-note" role="note">🔁 Repeating event. When you tap Done, you choose: this day only, or all of them.</div>' : ''}
      <div class="group">
        <input class="row-input" id="f-title" value="${esc(f.title)}" placeholder="${f.work ? 'Title (optional)' : 'Title'}" aria-label="Title" autocomplete="off">
        <input class="row-input" id="f-loc" value="${esc(f.location)}" placeholder="Location (optional)" aria-label="Location, optional" autocomplete="off">
      </div>
      <div class="group"><label class="row"><span>Client appointment</span>${sw('f-work', f.work)}</label></div>

      <div id="work-fields" ${f.work ? '' : 'hidden'}>
        <h2 class="group-label">CUSTOMER</h2>
        <div class="group">
          <input class="row-input" id="f-customer" list="dl-cust" value="${esc(f.customer)}" placeholder="Customer name" aria-label="Customer name" autocomplete="off">
          <input class="row-input" id="f-phone" type="tel" value="${esc(f.phone)}" placeholder="Phone (optional)" aria-label="Phone">
        </div>${dl('dl-cust', custList)}
        ${MIC_TIP}
        <div id="cust-imp"></div>
        <div id="pkg-box"></div>
        <h2 class="group-label">SERVICES</h2>
        <div class="group"><div id="svc-lines"></div><button class="row add-row" id="add-svc"><span class="pc" aria-hidden="true">+</span>add service</button></div>
        ${chips('services')}${dl('dl-svc', S.services)}
        <h2 class="group-label">PRODUCTS SOLD</h2>
        <div class="group"><div id="prod-lines"></div><button class="row add-row" id="add-prod"><span class="pc" aria-hidden="true">+</span>add product</button></div>
        ${chips('products')}${dl('dl-prod', S.products)}
        <h2 class="group-label">PAYMENT</h2>
        <div class="group"><div class="seg" id="pay" role="group" aria-label="Payment method">${PAY_METHODS.map((p) => `<button class="${f.payment === p ? 'on' : ''}" data-p="${p}" aria-pressed="${f.payment === p}">${p}</button>`).join('')}</div>
          <label class="row paid-row${f.paid ? ' on' : ''}" id="paid-row"><span><b>Paid</b><span class="sub" id="paid-sub">${f.paid ? 'Payment received' : 'Not paid yet'}</span></span>${sw('f-paid', f.paid)}</label></div>
        <div class="group"><div class="row"><b>Total</b><b class="val total" id="total" aria-live="polite">S$0.00</b></div></div>
      </div>

      <div class="group">
        <label class="row"><span>All-day</span>${sw('f-allday', f.allDay)}</label>
        <div class="row"><span>Starts</span><span class="dt"><input type="date" id="f-sdate" value="${f.startDate}" aria-label="Start date"><input type="time" id="f-stime" value="${f.startTime}" aria-label="Start time" ${f.allDay ? 'hidden' : ''}></span></div>
        <div class="row"><span>Ends</span><span class="dt"><input type="date" id="f-edate" value="${f.endDate}" aria-label="End date"><input type="time" id="f-etime" value="${f.endTime}" aria-label="End time" ${f.allDay ? 'hidden' : ''}></span></div>
        <div id="rep-rows"></div>
      </div>
      <div class="group">
        ${!ev && !f.work && writable.length > 1 ? `<div class="row"><label for="f-cal">Calendar</label><select class="row-select" id="f-cal">${writable.map((c) => `<option value="${esc(c.id)}"${c.id === f.calId ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>` : ''}
        <div class="row"><label for="f-rem">Alert</label><select class="row-select" id="f-rem">${remOpts}</select></div>
      </div>
      <h2 class="group-label">COLOUR</h2>
      <div class="group"><div class="swatches" id="f-color" role="group" aria-label="Colour">
        <button class="sw def${!f.color ? ' on' : ''}" data-c="" style="--c:${esc(strong(f.work ? CLIENT_COLOR : calById(f.calId).color))}" aria-pressed="${!f.color}"><span>Default</span></button>
        ${Object.entries(GCOLORS).map(([id, [nm, hex]]) => `<button class="sw${String(f.color) === id ? ' on' : ''}" data-c="${id}" style="--c:${strong(hex)}" aria-pressed="${String(f.color) === id}"><span>${nm}</span></button>`).join('')}
      </div></div>
      <h2 class="group-label">NOTES</h2>
      <div class="group"><textarea class="row-input notes-in" id="f-notes" placeholder="Notes" aria-label="Notes">${esc(f.notes)}</textarea></div>
      ${MIC_TIP}
      ${ev ? '<div class="group"><button class="row center red" id="ed-del">Delete Event</button></div>' : ''}
    </div>`;
  drawLines(); drawImportant(); drawRepeat(); drawPkgBox();
  const bind = (id, key, evName = 'input', get = (x) => x.value) => {
    const x = $('#' + id, el); if (!x) return;
    x.addEventListener(evName, () => { f[key] = get(x); onFormChange(); });
  };
  bind('f-customer', 'customer'); bind('f-phone', 'phone'); bind('f-title', 'title');
  bind('f-loc', 'location'); bind('f-notes', 'notes'); bind('f-edate', 'endDate', 'change'); bind('f-etime', 'endTime', 'change');
  bind('f-rem', 'reminder', 'change', (x) => (x.value === 'default' ? 'default' : Number(x.value)));
  bind('f-cal', 'calId', 'change');
  const fcal = $('#f-cal', el);
  if (fcal) fcal.addEventListener('change', () => { const d = $('#f-color .sw.def', el); if (d) d.style.setProperty('--c', strong(calById(f.calId).color)); });
  const fillPhone = () => {
    const c = S.customers[custKey(f.customer)];
    if (c && c.phone && !f.phone) { f.phone = c.phone; $('#f-phone', el).value = c.phone; onFormChange(); }
  };
  $('#f-customer', el).addEventListener('change', fillPhone);
  $('#f-customer', el).addEventListener('input', () => { drawImportant(); drawPkgBox(); if (S.customers[custKey(f.customer)]) fillPhone(); });
  $('#f-sdate', el).addEventListener('change', (e) => {
    const old = parseYmd(f.startDate), nu = e.target.value; if (!nu) return;
    const span = Math.round((parseYmd(f.endDate) - old) / 864e5);
    f.startDate = nu; f.endDate = ymd(addDays(parseYmd(nu), Math.max(0, span)));
    $('#f-edate', el).value = f.endDate;
    if (f.repeat && f.repeat.until < nu) { f.repeat.until = ymd(addDays(parseYmd(nu), 91)); drawRepeat(); }
    onFormChange();
  });
  $('#f-stime', el).addEventListener('change', (e) => {
    const nu = e.target.value; if (!nu) return;
    const dur = Math.max(15, toMin(f.endTime) - toMin(f.startTime));
    f.startTime = nu;
    const end = toMin(nu) + dur;
    if (end < 24 * 60) { f.endTime = fromMin(end); $('#f-etime', el).value = f.endTime; }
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
  $('#f-paid', el).addEventListener('change', (e) => {
    f.paid = e.target.checked; $('#paid-row', el).classList.toggle('on', f.paid);
    $('#paid-sub', el).textContent = f.paid ? 'Payment received' : 'Not paid yet'; onFormChange();
  });
  $('#add-svc', el).onclick = () => { f.services.push({ name: '', price: '' }); drawLines(); onFormChange(); focusLast('#svc-lines', 2); };
  $('#add-prod', el).onclick = () => { f.products.push({ name: '', qty: 1, price: '' }); drawLines(); onFormChange(); focusLast('#prod-lines', 3); };
  [['services', 'services-chips'], ['products', 'products-chips']].forEach(([key, id]) => {
    const box = $('#' + id, el); if (!box) return;
    box.onclick = (e) => {
      const b = e.target.closest('.chip'); if (!b) return;
      const p = S[key][+b.dataset.i]; if (!p) return;
      let line = f[key].find((x) => !String(x.name || '').trim() && !String(x.price ?? '').trim());
      if (!line) { line = key === 'products' ? { name: '', qty: 1, price: '' } : { name: '', price: '' }; f[key].push(line); }
      line.name = p.name; line.price = p.price != null ? String(p.price) : ''; line.auto = true;
      if (key === 'services') applyDurations();
      drawLines(); onFormChange();
      toast('Added ' + p.name, 1500);
    };
  });
  $('#pay', el).onclick = (e) => {
    const b = e.target.closest('[data-p]'); if (!b) return;
    f.payment = f.payment === b.dataset.p ? '' : b.dataset.p;
    $$('#pay button', el).forEach((c) => { c.classList.toggle('on', c.dataset.p === f.payment); c.setAttribute('aria-pressed', c.dataset.p === f.payment); }); onFormChange();
  };
  $('#f-color', el).onclick = (e) => {
    const b = e.target.closest('[data-c]'); if (!b) return;
    f.color = b.dataset.c;
    $$('#f-color .sw', el).forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-pressed', x === b); }); onFormChange();
  };
  $('#ed-cancel', el).onclick = () => popSheet();
  $('#ed-save', el).onclick = () => saveEvent().catch((e) => { $('#ed-save', el).disabled = false; handleErr(e); });
  const del = $('#ed-del', el); if (del) del.onclick = () => deleteEvent(ev).catch(handleErr);
  updateTotal();
}
// Red "Important / allergies" box when the chosen customer has one
function drawImportant() {
  const box = editor && $('#cust-imp', editor.el); if (!box) return;
  const c = S.customers[custKey(editor.form.customer)];
  box.innerHTML = c && c.important ? `<div class="imp-banner" role="note"><b>⚠ Important / allergies</b><span>${esc(c.important)}</span></div>` : '';
}
// End time follows the length of the chosen services (from her presets)
function applyDurations() {
  const f = editor.form; if (f.allDay) return;
  let total = 0, any = false;
  f.services.forEach((s) => { const p = findPreset('services', s.name); if (p) { total += Number(p.duration) || 60; any = true; } });
  if (!any) return;
  const end = toMin(f.startTime) + total;
  if (end >= 24 * 60) return;
  f.endTime = fromMin(end); f.endDate = f.startDate;
  const et = $('#f-etime', editor.el), ed = $('#f-edate', editor.el);
  if (et) et.value = f.endTime; if (ed) ed.value = f.endDate;
}
function focusLast(sel, per) { const ins = $$(sel + ' input', editor.el); if (ins.length) ins[ins.length - per].focus(); }
function drawLines() {
  const f = editor.form, el = editor.el;
  $('#svc-lines', el).innerHTML = f.services.map((s, i) => `
    <div class="line" data-i="${i}"><button class="minus" data-x aria-label="Remove service ${esc(s.name || i + 1)}">−</button>
      <input data-k="name" list="dl-svc" placeholder="Service, e.g. Hydrating facial" aria-label="Service ${i + 1} name" value="${esc(s.name)}" autocomplete="off">
      ${f.packageId ? `<span class="amt pkg-amt" aria-label="Paid by package">Package</span>` : `<input data-k="price" class="amt" inputmode="decimal" placeholder="${priceHint('services', s.name)}" aria-label="Service ${i + 1} price in dollars" value="${esc(s.price)}">`}</div>`).join('');
  $('#prod-lines', el).innerHTML = f.products.map((p, i) => `
    <div class="line pline" data-i="${i}"><button class="minus" data-x aria-label="Remove product ${esc(p.name || i + 1)}">−</button>
      <input data-k="name" list="dl-prod" placeholder="Product" aria-label="Product ${i + 1} name" value="${esc(p.name)}" autocomplete="off">
      <div class="pl-2"><span class="stepper"><button class="step" data-step="-1" aria-label="Fewer">−</button>
        <input data-k="qty" class="qty" inputmode="numeric" value="${esc(p.qty)}" aria-label="Product ${i + 1} quantity"><button class="step" data-step="1" aria-label="More">+</button></span>
        <span class="times" aria-hidden="true">×</span>
        <input data-k="price" class="amt" inputmode="decimal" placeholder="${priceHint('products', p.name)}" aria-label="Product ${i + 1} price each in dollars" value="${esc(p.price)}"></div></div>`).join('');
  [['#svc-lines', 'services'], ['#prod-lines', 'products']].forEach(([sel, key]) => {
    const root = $(sel, el);
    root.oninput = (e) => {
      const row = e.target.closest('[data-i]'); if (!row || !e.target.dataset.k) return;
      const line = f[key][+row.dataset.i], k = e.target.dataset.k;
      const wasPreset = k === 'name' && !!findPreset(key, line.name);
      line[k] = e.target.value;
      if (k === 'price') line.auto = false;
      if (k === 'name') {
        const pin = row.querySelector('[data-k=price]');
        if (!pin) { if (key === 'services' && findPreset(key, e.target.value) && !wasPreset) applyDurations(); onFormChange(); return; }
        pin.placeholder = priceHint(key, e.target.value);
        const p = findPreset(key, e.target.value);
        // Picking one of her saved services/products fills in its price (she can still change it)
        if (p && !wasPreset) {
          if (p.price != null && (String(line.price ?? '').trim() === '' || line.auto)) {
            line.price = String(p.price); line.auto = true; row.querySelector('[data-k=price]').value = line.price;
          }
          if (key === 'services') applyDurations();
        }
      }
      onFormChange();
    };
    root.onclick = (e) => {
      const st = e.target.closest('[data-step]');
      if (st) {
        const row = st.closest('[data-i]'), line = f[key][+row.dataset.i];
        line.qty = Math.max(1, (line.qty === '' || line.qty == null ? 1 : num(line.qty)) + Number(st.dataset.step));
        row.querySelector('[data-k=qty]').value = line.qty; onFormChange(); return;
      }
      if (!e.target.closest('[data-x]')) return;
      f[key].splice(+e.target.closest('[data-i]').dataset.i, 1); drawLines(); onFormChange();
    };
  });
}
function priceHint(list, name) {
  const it = findPreset(list, name);
  if (!it) return 'S$';
  const v = it.price != null ? it.price : it.lastPrice;
  return v != null ? 'S$' + v : 'S$';
}
function onFormChange() { updateTotal(); saveDraftIfOpen(); }
function updateTotal() {
  if (!editor) return;
  const el = $('#total', editor.el); if (el) el.textContent = money(workTotals(cleanWork(editor.form)).total);
}
function cleanWork(f) {
  const pk = f.packageId && findPackage(f.packageId) && custKey(findPackage(f.packageId).key) === custKey(f.customer) ? f.packageId : '';
  const w = {
    customer: String(f.customer || '').trim(), phone: String(f.phone || '').trim(), payment: f.payment || '', paid: !!f.paid,
    // A session paid by a package: the service is listed at S$0 (the package was counted when it was sold)
    services: f.services.filter((s) => String(s.name).trim() || String(s.price ?? '').trim()).map((s) => ({ name: String(s.name).trim(), price: pk ? 0 : num(s.price) })),
    products: f.products.filter((p) => String(p.name).trim() || String(p.price ?? '').trim()).map((p) => ({ name: String(p.name).trim(), qty: p.qty === '' ? 1 : num(p.qty), price: num(p.price) }))
  };
  if (pk) { w.packageId = pk; if (!w.services.length) w.services.push({ name: findPackage(pk).pkg.name, price: 0 }); }
  return w;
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
function eventTimes(f) {
  if (f.allDay) {
    const ed = f.endDate && f.endDate >= f.startDate ? f.endDate : f.startDate;
    return { start: { date: f.startDate }, end: { date: ymd(addDays(parseYmd(ed), 1)) } };
  }
  const s = new Date(`${f.startDate}T${f.startTime || '10:00'}`);
  let e = new Date(`${f.endDate || f.startDate}T${f.endTime || f.startTime}`);
  if (!(e > s)) e = new Date(s.getTime() + 3600e3);
  return { start: { dateTime: isoLocal(s), timeZone: TZ }, end: { dateTime: isoLocal(e), timeZone: TZ } };
}
// Put the editor's fields onto a full copy of the event (keeps details we don't show: guests, links…)
function applyForm(body, f, w, keepPay) {
  body.summary = String(f.title).trim() || (w ? autoTitle(w.customer) : '');
  body.location = f.location || '';
  if (f.reminder === 'default') body.reminders = { useDefault: true };
  else body.reminders = { useDefault: false, overrides: Number(f.reminder) >= 0 ? [{ method: 'popup', minutes: Number(f.reminder) }] : [] };
  const priv = { ...((body.extendedProperties && body.extendedProperties.private) || {}) };
  if (w && keepPay) {   // "All events": paid / payment stay as they were on the series (they are per day)
    const old = decodeWork(body);
    if (old) { w = { ...w, paid: old.paid, payment: old.payment }; }
  }
  Object.keys(priv).forEach((k) => { if (k.startsWith('gb')) delete priv[k]; });
  if (w) Object.assign(priv, encodeWork(w));
  body.extendedProperties = { ...(body.extendedProperties || {}), private: priv };
  body.description = (String(f.notes || '').trim() + (w ? MARK + workSummary(w) : '')).trim();
  if (f.color && GCOLORS[f.color]) { body.colorId = String(f.color); priv.gbCol = String(f.color); }
  else if (w) body.colorId = WORK_COLOR;
  else delete body.colorId;
  return body;
}
function setRuleParts(line, patch) {
  const parts = line.replace(/^RRULE:/i, '').split(';').filter(Boolean).map((kv) => kv.split('='));
  const out = parts.filter(([k]) => !(k.toUpperCase() in patch));
  Object.entries(patch).forEach(([k, v]) => { if (v != null) out.push([k, v]); });
  return 'RRULE:' + out.map(([k, v]) => k + '=' + v).join(';');
}
const gStart = (x) => (x.date ? parseYmd(x.date) : new Date(x.dateTime));
const origStartOf = (ev) => (ev.raw.originalStartTime ? gStart(ev.raw.originalStartTime) : ev.start);
// End a series just before `at` (keeps its earlier days)
function cutSeries(master, at) {
  const allDay = !!master.start.date;
  const until = allDay ? ymd(addDays(midnight(at), -1)).replace(/-/g, '') : utcStamp(new Date(at.getTime() - 1000));
  master.recurrence = (master.recurrence || []).map((l) => (/^RRULE:/i.test(l) ? setRuleParts(l, { COUNT: null, UNTIL: until }) : l));
  return master;
}
async function saveEvent() {
  const { ev, form: f, el } = editor;
  const w = f.work ? cleanWork(f) : null;
  if (f.work && !w.customer) { toast('Please enter the customer name'); $('#f-customer', el).focus(); return; }
  if (!f.work && !String(f.title).trim()) { toast('Please enter a title'); $('#f-title', el).focus(); return; }
  if (!f.startDate) { toast('Please choose a date'); return; }
  if (f.repeat && f.repeat.kind === 'loading') { toast('One moment, loading the repeat…'); return; }
  const go = (scope) => doSave(scope).catch((e) => { const b = $('#ed-save', el); if (b) b.disabled = false; handleErr(e); });
  if (ev && ev.recurring) {
    const repChanged = editor.repeatOrig && JSON.stringify(f.repeat) !== editor.repeatOrig;
    const items = [];
    if (!repChanged) items.push(['This event only', () => go('this')]);
    items.push(['This and all following', () => go('following')], ['All events', () => go('all')]);
    openMenu(items, repChanged ? 'Change the repeat for:' : 'This is a repeating event. Save for:');
    return;
  }
  return go(ev ? 'single' : 'new');
}
async function doSave(scope) {
  const { ev, form: f, el } = editor;
  const w = f.work ? cleanWork(f) : null;
  const { start, end } = eventTimes(f);
  $('#ed-save', el).disabled = true;
  const rule = buildRRule(f.repeat, f.allDay);
  let calId = ev ? ev.calId : (w ? workCalId() : (f.calId || workCalId()));
  const evUrl = ev && evUrlOf(ev.calId, ev.id);
  let saved, series = !!rule, msg = ev ? 'Saved' : 'Added', old = null;
  if (scope === 'new' || scope === 'single' || scope === 'this') {
    // Start from the latest full copy of the event, so details we don't show (guests, video links,
    // changes made on another device) are kept when we save.
    const body = ev ? await api(evUrl) : {};
    applyForm(body, f, w);
    body.start = start; body.end = end;
    if (scope === 'this') { delete body.recurrence; series = true; }
    else if (rule) body.recurrence = [rule];
    else delete body.recurrence;
    if (ev) saved = await api(evUrl, { method: 'PUT', json: body });
    else saved = await api(`${CAL}/calendars/${encodeURIComponent(calId)}/events`, { method: 'POST', json: body });
    if (scope === 'this') msg = 'Saved for this day';
    // A personal event turned into a client appointment moves to the client calendar,
    // so it is counted in Reports and Customers.
    if (ev && w && calId !== workCalId() && scope === 'single') {
      try {
        saved = await api(`${evUrl}/move?destination=${encodeURIComponent(workCalId())}`, { method: 'POST' });
        calId = workCalId();
      } catch (e) { if (e instanceof AuthPending) throw e; console.warn('move failed', e); }
    }
  } else {
    const mUrl = evUrlOf(ev.calId, ev.seriesId);
    const master = await api(mUrl);
    old = JSON.parse(JSON.stringify(master));
    const at = origStartOf(ev), mStart = gStart(master.start);
    if (scope === 'following' && at > mStart) {
      await api(mUrl, { method: 'PUT', json: cutSeries(master, at) });
      let rep = f.repeat;
      // same "after N times" as before: only the remaining times carry over to the new part
      if (rep.end === 'count' && editor.repeatOrig && JSON.stringify(rep) === editor.repeatOrig) rep = { ...rep, count: Math.max(1, rep.count - occurrencesBefore(mStart, rep, at)) };
      const nr = rep.kind === 'other' ? null : buildRRule(rep, f.allDay);
      const body = applyForm({}, f, w);
      body.start = start; body.end = end;
      if (nr) body.recurrence = [nr];
      else if (rep.kind === 'other' || rep.kind === 'unknown') body.recurrence = (old.recurrence || []).map((l) => (/^RRULE:/i.test(l) ? setRuleParts(l, { COUNT: null }) : l));
      saved = await api(`${CAL}/calendars/${encodeURIComponent(ev.calId)}/events`, { method: 'POST', json: body });
      msg = 'Saved for this and following days';
    } else {
      // All events: move the series by as many days as this day was moved, with the new times
      const dayShift = Math.round((parseYmd(f.startDate) - midnight(at)) / 864e5);
      const newDay = addDays(midnight(mStart), dayShift);
      if (f.allDay) {
        const span = Math.max(0, Math.round((parseYmd(f.endDate || f.startDate) - parseYmd(f.startDate)) / 864e5));
        master.start = { date: ymd(newDay) }; master.end = { date: ymd(addDays(newDay, span + 1)) };
      } else {
        const dur = new Date(end.dateTime) - new Date(start.dateTime);
        const s = new Date(`${ymd(newDay)}T${f.startTime || '10:00'}`);
        master.start = { dateTime: isoLocal(s), timeZone: TZ }; master.end = { dateTime: isoLocal(new Date(s.getTime() + dur)), timeZone: TZ };
      }
      applyForm(master, f, w, true);
      if (rule) master.recurrence = [rule];
      else if (f.repeat.kind === 'never') { delete master.recurrence; msg = 'Saved. It no longer repeats.'; }
      saved = await api(mUrl, { method: 'PUT', json: master });
      if (msg === 'Saved') msg = 'Saved for all days';
    }
    series = true;
  }
  if (w) {
    w.services.forEach((s) => { if (!w.packageId) rememberItem('services', s.name, s.price); else rememberItem('services', s.name, null); });
    w.products.forEach((p) => rememberItem('products', p.name, p.price));
    // Editing an old appointment of a deleted customer doesn't bring them back; a new booking does
    if (!(ev && isDeletedCust(custKey(w.customer)))) rememberCustomer(w.customer, w.phone, f.startDate <= ymd(new Date()) ? f.startDate : null);
    saveSettings();
  }
  invalidateCache();
  if (series) applyLocal(ev ? ev.id : null, null);
  else if (saved && saved.id) applyLocal(ev ? ev.id : null, saved, calId);
  selDate = parseYmd(f.startDate);
  viewMonth = new Date(selDate.getFullYear(), selDate.getMonth(), 1);
  if (tab === 'calendar' && calView === 'year') calView = 'month';
  dayScrolled = null;
  closeAllSheets();
  toast(msg);
  render();
}

/* ---------- Repeating appointments (Google Calendar RRULE) ---------- */
const REPEATS = [['never', 'Never'], ['w1', 'Every week'], ['w2', 'Every 2 weeks'], ['w3', 'Every 3 weeks'], ['w4', 'Every 4 weeks'],
  ['m1', 'Every month (same date)'], ['custom', 'Custom…']];
const UNITS = [['days', 'days'], ['weeks', 'weeks'], ['months', 'months']];
const defaultRepeat = (day) => ({ kind: 'never', n: 2, unit: 'weeks', end: 'never', count: 10, until: ymd(addDays(parseYmd(day || ymd(new Date())), 91)) });
function parseRRule(recurrence, startDay) {
  const r = defaultRepeat(startDay);
  const line = (recurrence || []).find((x) => /^RRULE:/i.test(x));
  if (!line) return r;
  const parts = {};
  line.slice(6).split(';').forEach((kv) => { const [k, v] = kv.split('='); if (k) parts[k.toUpperCase()] = v || ''; });
  const known = ['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'WKST'];
  const n = Math.max(1, parseInt(parts.INTERVAL || '1', 10) || 1);
  const sd = parseYmd(startDay);
  // BYDAY equal to the start's own weekday (or BYMONTHDAY = start date) is the same as no BYDAY
  const DAYC = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
  if (parts.BYDAY && parts.FREQ === 'WEEKLY' && parts.BYDAY === DAYC[sd.getDay()]) delete parts.BYDAY;
  if (parts.BYMONTHDAY && parts.FREQ === 'MONTHLY' && Number(parts.BYMONTHDAY) === sd.getDate()) delete parts.BYMONTHDAY;
  if (Object.keys(parts).some((k) => !known.includes(k)) || !['DAILY', 'WEEKLY', 'MONTHLY'].includes(parts.FREQ)) {
    return { ...r, kind: 'other', raw: (recurrence || []).slice(), text: line };
  }
  if (parts.FREQ === 'WEEKLY' && n <= 4) r.kind = 'w' + n;
  else if (parts.FREQ === 'MONTHLY' && n === 1) r.kind = 'm1';
  else { r.kind = 'custom'; r.n = n; r.unit = { DAILY: 'days', WEEKLY: 'weeks', MONTHLY: 'months' }[parts.FREQ]; }
  if (parts.COUNT) { r.end = 'count'; r.count = Math.max(1, parseInt(parts.COUNT, 10) || 1); }
  else if (parts.UNTIL) {
    r.end = 'until';
    const u = parts.UNTIL, d = new Date(Date.UTC(+u.slice(0, 4), +u.slice(4, 6) - 1, +u.slice(6, 8), +(u.slice(9, 11) || 0), +(u.slice(11, 13) || 0)));
    r.until = u.length > 8 ? ymd(d) : `${u.slice(0, 4)}-${u.slice(4, 6)}-${u.slice(6, 8)}`;
  }
  return r;
}
const utcStamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
// The RRULE line for the editor's choice (null = not repeating)
function buildRRule(rep, allDay) {
  if (!rep || rep.kind === 'never' || rep.kind === 'loading' || rep.kind === 'unknown') return null;
  if (rep.kind === 'other') return null;
  let freq, n = 1;
  if (/^w\d$/.test(rep.kind)) { freq = 'WEEKLY'; n = Number(rep.kind[1]); }
  else if (rep.kind === 'm1') freq = 'MONTHLY';
  else { freq = { days: 'DAILY', weeks: 'WEEKLY', months: 'MONTHLY' }[rep.unit] || 'WEEKLY'; n = Math.max(1, Math.min(99, Math.round(num(rep.n)) || 1)); }
  let s = 'RRULE:FREQ=' + freq + (n > 1 ? ';INTERVAL=' + n : '');
  if (rep.end === 'count') s += ';COUNT=' + Math.max(1, Math.min(730, Math.round(num(rep.count)) || 1));
  else if (rep.end === 'until' && rep.until) s += ';UNTIL=' + (allDay ? rep.until.replace(/-/g, '') : utcStamp(new Date(rep.until + 'T23:59:59')));
  return s;
}
function repeatText(rep) {
  if (rep.kind === 'other') return 'Custom repeat set in Google Calendar';
  const base = rep.kind === 'custom' ? `Every ${rep.n} ${rep.unit}` : (REPEATS.find((r) => r[0] === rep.kind) || ['', ''])[1];
  if (rep.end === 'count') return `${base}, ${rep.count} times`;
  if (rep.end === 'until') return `${base}, until ${fmtShort(parseYmd(rep.until))} ${rep.until.slice(0, 4)}`;
  return base;
}
// How many times a simple series has happened before `at` (to carry COUNT over when splitting)
function occurrencesBefore(startDt, rep, at) {
  if (!rep || rep.kind === 'other' || rep.kind === 'never') return 0;
  const step = /^w\d$/.test(rep.kind) ? ['w', Number(rep.kind[1])] : rep.kind === 'm1' ? ['m', 1] : [rep.unit[0], Math.max(1, Number(rep.n) || 1)];
  let n = 0, d = new Date(startDt);
  for (let i = 0; d < at && i < 2000; i++) {
    n++;
    if (step[0] === 'd') d = addDays(startDt, step[1] * (i + 1));
    else if (step[0] === 'w') d = addDays(startDt, 7 * step[1] * (i + 1));
    else { d = new Date(startDt); d.setMonth(startDt.getMonth() + step[1] * (i + 1)); }
  }
  return n;
}
function drawRepeat() {
  const box = editor && $('#rep-rows', editor.el); if (!box) return;
  const f = editor.form, r = f.repeat || (f.repeat = defaultRepeat(f.startDate));
  if (r.kind === 'loading') { box.innerHTML = '<div class="row"><span>Repeat</span><span class="val muted">Loading…</span></div>'; return; }
  const opts = REPEATS.map(([k, l]) => `<option value="${k}"${r.kind === k ? ' selected' : ''}>${l}</option>`).join('') +
    (r.kind === 'other' ? `<option value="other" selected>As set in Google</option>` : '') +
    (r.kind === 'unknown' ? `<option value="unknown" selected>Repeats (can’t load)</option>` : '');
  const more = r.kind === 'never' || r.kind === 'other' || r.kind === 'unknown' ? '' : `
    ${r.kind === 'custom' ? `<div class="row rep-custom"><span>Every</span><span class="rep-pair">
      <input class="num-in" id="f-rep-n" inputmode="numeric" value="${esc(r.n)}" aria-label="Repeat every how many">
      <select class="row-select boxed" id="f-rep-unit" aria-label="Days, weeks or months">${UNITS.map(([k, l]) => `<option value="${k}"${r.unit === k ? ' selected' : ''}>${l}</option>`).join('')}</select></span></div>` : ''}
    <div class="row"><label for="f-rep-end">End repeat</label><select class="row-select" id="f-rep-end">
      <option value="never"${r.end === 'never' ? ' selected' : ''}>Never</option>
      <option value="count"${r.end === 'count' ? ' selected' : ''}>After a number of times</option>
      <option value="until"${r.end === 'until' ? ' selected' : ''}>On a date</option></select></div>
    ${r.end === 'count' ? `<div class="row"><span>Number of times</span><input class="num-in" id="f-rep-count" inputmode="numeric" value="${esc(r.count)}" aria-label="Number of times"></div>` : ''}
    ${r.end === 'until' ? `<div class="row"><span>Last date</span><span class="dt"><input type="date" id="f-rep-until" value="${esc(r.until)}" min="${esc(f.startDate)}" aria-label="Last date"></span></div>` : ''}`;
  box.innerHTML = `<div class="row"><label for="f-rep">Repeat</label><select class="row-select" id="f-rep">${opts}</select></div>${more}
    ${r.kind !== 'never' ? `<div class="row rep-sum"><span class="small">🔁 ${esc(repeatText(r))}</span></div>` : ''}`;
  const el = editor.el, ch = () => { drawRepeat(); onFormChange(); };
  $('#f-rep', el).onchange = (e) => { r.kind = e.target.value; ch(); };
  const on = (id, k, evn = 'change', fn = (v) => v) => { const x = $(id, el); if (x) x.addEventListener(evn, () => { r[k] = fn(x.value); evn === 'change' ? ch() : onFormChange(); }); };
  on('#f-rep-unit', 'unit'); on('#f-rep-end', 'end');
  on('#f-rep-n', 'n', 'input', (v) => Math.max(1, Math.min(99, Math.round(num(v)) || 1)));
  on('#f-rep-count', 'count', 'input', (v) => Math.max(1, Math.min(730, Math.round(num(v)) || 1)));
  on('#f-rep-until', 'until');
  ['#f-rep-n', '#f-rep-count'].forEach((id) => { const x = $(id, el); if (x) x.addEventListener('blur', () => drawRepeat()); });
}

/* ---------- Packages (prepaid sessions), stored in settings.json under the customer ---------- */
// sessions used = appointments linked to the package (delete one and the session comes back)
let pkgUse = null;   // Map packageId -> [appointments], from the last full history load
function computePkgUse(evs) {
  const m = new Map();
  evs.forEach((e) => { const id = e.work && e.work.packageId; if (id) { if (!m.has(id)) m.set(id, []); m.get(id).push(e); } });
  pkgUse = m; return m;
}
const custPackages = (key) => { const c = S.customers[key]; return c && Array.isArray(c.packages) ? c.packages : []; };
function findPackage(id) {
  if (!id) return null;
  for (const [key, c] of Object.entries(S.customers)) {
    const pkg = c && Array.isArray(c.packages) && c.packages.find((p) => p.id === id);
    if (pkg) return { key, pkg };
  }
  return null;
}
// { used, left, expired, warn, text } (used = null while history is still loading)
function pkgStatus(pkg, excludeId) {
  const today = ymd(new Date());
  const expired = !!(pkg.expires && pkg.expires < today);
  if (!pkgUse) return { used: null, left: null, expired, warn: expired, text: expired ? 'Expired' : '…' };
  const used = (pkgUse.get(pkg.id) || []).filter((e) => e.id !== excludeId).length;
  const total = Math.max(0, Math.round(num(pkg.total)));
  const left = Math.max(0, total - used);
  const bits = [`${left} of ${total} left`];
  if (expired) bits.push('expired ' + fmtShort(parseYmd(pkg.expires)));
  else if (left === 1) bits.push('last one');
  else if (left === 0) bits.push('all used');
  return { used, left, expired, warn: expired || left <= 1, text: bits.join(' · ') };
}
// "10 Facials · 6 of 10 left" (counts this appointment as used)
function pkgLine(id) {
  const f = findPackage(id); if (!f) return 'Package (removed)';
  return f.pkg.name + ' · ' + pkgStatus(f.pkg).text;
}
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
// "Use package session" in the appointment editor
function drawPkgBox() {
  const box = editor && $('#pkg-box', editor.el); if (!box) return;
  const f = editor.form, key = custKey(f.customer), list = custPackages(key);
  const cur = f.packageId && findPackage(f.packageId);
  if (!list.length && !cur) { box.innerHTML = ''; if (f.packageId) { f.packageId = ''; drawLines(); } return; }
  if (cur && cur.key !== key) { f.packageId = ''; drawLines(); }
  if (!pkgUse) workEvents().then(() => { if (editor && editor.form === f) drawPkgBox(); }).catch(() => {});
  const exclude = editor.ev ? editor.ev.id : null;
  const opts = list.map((p) => ({ p, st: pkgStatus(p, exclude) }));
  const on = !!f.packageId;
  const chosen = opts.find((o) => o.p.id === f.packageId);
  box.innerHTML = `<h2 class="group-label">PACKAGE</h2><div class="group pkg-group">
    <label class="row paid-row${on ? ' on' : ''}"><span><b>Use package session</b><span class="sub">${on && chosen ? esc(chosen.p.name) + ': ' + esc(chosen.st.text) : 'Takes one session off her package'}</span></span>
      <span class="switch"><input type="checkbox" id="f-pkg" ${on ? 'checked' : ''}><i></i></span></label>
    ${on && opts.length > 1 ? `<div class="seg" id="pkg-pick" role="group" aria-label="Which package">${opts.map((o) => `<button data-pk="${esc(o.p.id)}" class="${o.p.id === f.packageId ? 'on' : ''}" aria-pressed="${o.p.id === f.packageId}">${esc(o.p.name)}</button>`).join('')}</div>` : ''}
    ${on && chosen && chosen.st.warn ? `<div class="row pkg-warn" role="alert">⚠ ${esc(chosen.st.expired ? 'This package has expired.' : chosen.st.left === 0 ? 'No sessions left on this package.' : 'This is the last session on this package.')}</div>` : ''}
    ${!on ? opts.map((o) => `<div class="row"><span>${esc(o.p.name)}</span><span class="val${o.st.warn ? ' warn-text' : ''}">${esc(o.st.text)}</span></div>`).join('') : ''}
  </div>`;
  $('#f-pkg', box).onchange = (e) => {
    if (e.target.checked) {
      const best = opts.find((o) => !o.st.expired && (o.st.left == null || o.st.left > 0)) || opts[0];
      f.packageId = best.p.id;
      if (!workTotals(cleanWork(f)).prod) { f.paid = true; const pd = $('#f-paid', editor.el); if (pd) { pd.checked = true; $('#paid-row', editor.el).classList.add('on'); $('#paid-sub', editor.el).textContent = 'Payment received'; } }
    } else f.packageId = '';
    drawPkgBox(); drawLines(); onFormChange();
  };
  const pick = $('#pkg-pick', box);
  if (pick) pick.onclick = (e) => { const b = e.target.closest('[data-pk]'); if (!b) return; f.packageId = b.dataset.pk; drawPkgBox(); onFormChange(); };
}

/* ---------- Customers (Contacts style) ---------- */
let custSearch = '', custFilter = 'all';
const WB_TEMPLATE = 'Hi {name}, it’s been a while! Would you like to book your next facial? 😊';
const winbackWeeks = () => Math.max(1, Math.min(52, Math.round(num((S.winback || {}).weeks)) || 6));
const winbackTemplate = () => { const t = (S.winback || {}).template; return typeof t === 'string' && t.trim() ? t : WB_TEMPLATE; };
const fillTemplate = (t, name) => String(t).replace(/\{name\}/gi, String(name || '').trim());
// Customers whose last visit was more than N weeks ago and who have nothing booked
function winbackList(evs, now = new Date()) {
  const cutoff = addDays(midnight(now), -7 * winbackWeeks()), today = ymd(now), by = {};
  evs.forEach((e) => {
    const k = custKey(e.work.customer); if (!k) return;
    const o = by[k] || (by[k] = { last: null, up: false, name: e.work.customer, phone: '' });
    if (e.start <= now) { if (!o.last || e.start > o.last) o.last = e.start; } else o.up = true;
    if (e.work.phone) o.phone = e.work.phone;
  });
  return Object.entries(by).filter(([k, o]) => !isDeletedCust(k) && o.last && o.last < cutoff && !o.up && !(((S.customers[k] || {}).wbHide || '') > today))
    .map(([k, o]) => { const c = S.customers[k] || {}; return { key: k, name: c.name || o.name, phone: String(c.phone || o.phone || '').trim(), last: o.last }; })
    .sort((a, b) => b.last - a.last);
}
function renderCustomers() {
  setNav('', iconBtn('plus', 'nav-add'));
  $('#nav-add').onclick = () => openEditor(null, { work: true, date: ymd(new Date()) });
  const list = Object.entries(S.customers).filter(([, c]) => c && c.name).sort((a, b) => String(a[1].name).localeCompare(String(b[1].name)));
  $('#view').innerHTML = `<div class="page"><h1 class="large-title">Customers</h1>
    <div class="segmented cust-seg" role="group" aria-label="Show">
      <button data-cf="all" class="${custFilter === 'all' ? 'on' : ''}" aria-pressed="${custFilter === 'all'}">All</button>
      <button data-cf="winback" class="${custFilter === 'winback' ? 'on' : ''}" aria-pressed="${custFilter === 'winback'}">Haven’t visited lately<span id="wb-n"></span></button></div>
    <div id="c-all" ${custFilter === 'all' ? '' : 'hidden'}><input class="searchbar" id="c-search" type="search" placeholder="Search" aria-label="Search customers" value="${esc(custSearch)}">
    <div id="c-list"></div></div>
    <div id="c-wb" ${custFilter === 'winback' ? '' : 'hidden'}></div></div>`;
  $$('[data-cf]').forEach((b) => b.onclick = () => { custFilter = b.dataset.cf; renderCustomers(); window.scrollTo(0, 0); });
  const draw = () => {
    const q = custSearch.trim().toLowerCase(), pc = hasPhotoScope() ? photoCounts() : {};
    const rows = list.filter(([, c]) => !q || c.name.toLowerCase().includes(q) || (c.phone || '').includes(q));
    if (!rows.length) { $('#c-list').innerHTML = `<div class="empty">${list.length ? 'No results' : 'Customers appear here after you add a client appointment.'}</div>`; return; }
    const groups = {};
    rows.forEach(([k, c]) => { const ch = String(c.name).charAt(0); const L = /[a-z]/i.test(ch) ? ch.toUpperCase() : '#'; (groups[L] = groups[L] || []).push([k, c]); });
    $('#c-list').innerHTML = Object.keys(groups).sort().map((L) => `<h2 class="group-label">${L}</h2><div class="group">${groups[L].map(([k, c]) => {
      const n = pc[photoCustKey(k)] || 0, pk = custPackages(k).length;
      return `<button class="row" data-k="${esc(k)}" aria-label="${esc(c.name + (c.important ? ', has important notes' : '') + (n ? ', ' + plural(n, 'photo') : '') + (c.lastVisit ? ', last visit ' + fmtShort(parseYmd(c.lastVisit)) : ''))}"><span>${esc(c.name)}${c.important ? ' <span class="imp-dot" aria-hidden="true">⚠</span>' : ''}${n || pk ? `<span class="sub row-tags">${n ? `<span class="ph-count">📷 ${n}</span>` : ''}${pk ? `<span class="pk-count">🎟 ${plural(pk, 'package')}</span>` : ''}</span>` : ''}</span><span class="val muted small">${c.lastVisit ? fmtShort(parseYmd(c.lastVisit)) : ''}</span></button>`;
    }).join('')}</div>`).join('') +
      `<div class="foot-note">${rows.length} customer${rows.length === 1 ? '' : 's'}</div>`;
    $$('#c-list [data-k]').forEach((b) => b.onclick = () => openCustomer(b.dataset.k).catch(handleErr));
  };
  $('#c-search').oninput = (e) => { custSearch = e.target.value; draw(); };
  draw();
  drawWinback().catch(handleErr);
  if (hasPhotoScope() && !photoIdx) loadPhotoIndex().then(() => { if (tab === 'customers' && $('#c-list')) draw(); }).catch(() => {});
}
async function drawWinback() {
  const box = $('#c-wb'); if (!box) return;
  if (custFilter === 'winback' && !workHist) box.innerHTML = '<div class="spinner" role="status" aria-label="Loading"></div>';
  const list = winbackList(await workEvents());
  if (tab !== 'customers' || !$('#c-wb')) return;
  const n = $('#wb-n'); if (n) n.textContent = ` (${list.length})`;
  if (custFilter !== 'winback') return;
  box.innerHTML = `<div class="foot-note wb-intro">Customers whose last visit was more than ${plural(winbackWeeks(), 'week')} ago, with nothing booked. Change this in Settings.</div>
    ${list.length ? list.map((c, i) => `<div class="wb-card">
      <button class="wb-name" data-wbo="${i}">${esc(c.name)}${IC.chev.replace('class="chev"', 'class="chev fwd"')}</button>
      <div class="wb-last">Last visit ${esc(agoText(c.last))} · ${esc(fmtShort(c.last))} ${c.last.getFullYear()}</div>
      ${c.phone ? `<div class="wb-btns"><button class="wb-wa" data-wbw="${i}">${IC_WA}WhatsApp</button><a class="wb-call" href="${esc(telHref(c.phone))}" aria-label="Call ${esc(c.name)}">${IC_PHONE}Call</a></div>`
        : `<button class="wb-nophone" data-wbo="${i}">No phone number saved. Tap to add one.</button>`}
      <button class="wb-hide" data-wbh="${i}">Hide for 30 days</button></div>`).join('') : '<div class="empty">Everyone has visited recently. 🎉</div>'}`;
  $$('[data-wbo]', box).forEach((b) => b.onclick = () => openCustomer(list[+b.dataset.wbo].key).catch(handleErr));
  $$('[data-wbw]', box).forEach((b) => b.onclick = () => openWinbackMsg(list[+b.dataset.wbw]));
  $$('[data-wbh]', box).forEach((b) => b.onclick = () => {
    const c = list[+b.dataset.wbh], k = c.key;
    if (!S.customers[k]) S.customers[k] = { name: c.name, phone: c.phone, notes: '', lastVisit: ymd(c.last) };
    const before = S.customers[k].wbHide;
    S.customers[k].wbHide = ymd(addDays(new Date(), 30)); saveSettings(); drawWinback().catch(handleErr);
    toast(`${c.name} hidden for 30 days`, 6000, { label: 'Undo', fn: () => { if (before) S.customers[k].wbHide = before; else delete S.customers[k].wbHide; saveSettings(); drawWinback().catch(handleErr); } });
  });
}
// A ready message she can change before it opens in WhatsApp
function openWinbackMsg(c) {
  const msg = fillTemplate(winbackTemplate(), c.name);
  const el = pushSheet(`<div class="sheet-nav"><button class="nav-back" data-close>${IC.chev}<span>Back</span></button><h1 class="sheet-title">WhatsApp</h1><span></span></div>
    <div class="sheet-body">
      <h2 class="group-label">MESSAGE TO ${esc(c.name.toUpperCase())}</h2>
      <div class="group"><textarea class="row-input notes-in wb-msg" id="wb-msg" aria-label="Message">${esc(msg)}</textarea></div>
      <div class="field-hint">You can change the message before sending. ${MIC_TIP.replace(/<[^>]+>/g, '')}</div>
      <a class="btn-fill wa-send" id="wb-send" target="_blank" rel="noopener">${IC_WA}Open WhatsApp</a>
      <div class="foot-note">WhatsApp opens with the message ready. Tap send there.</div>
    </div>`);
  el.classList.add('grouped');
  const ta = $('#wb-msg', el), a = $('#wb-send', el);
  const upd = () => { a.href = waHref(c.phone) + '?text=' + encodeURIComponent(ta.value); };
  ta.oninput = upd; upd();
}
function agoText(d, now = new Date()) {
  const days = Math.round((midnight(now) - midnight(d)) / 864e5);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 14) return days + ' days ago';
  if (days < 60) return Math.round(days / 7) + ' weeks ago';
  if (days < 365) return Math.round(days / 30.4) + ' months ago';
  const y = Math.floor(days / 365);
  return y === 1 ? 'over a year ago' : y + ' years ago';
}
function custStats(evs, now = new Date()) {
  const past = evs.filter((e) => e.start <= now), upcoming = evs.filter((e) => e.start > now);
  const total = past.reduce((a, e) => a + workTotals(e.work).total, 0);
  return { past, upcoming, total, first: past[0] ? past[0].start : null, last: past.length ? past[past.length - 1].start : null };
}
async function openCustomer(key) {
  const c = S.customers[key] || { name: key, phone: '', notes: '', important: '' };
  const el = pushSheet(`<div class="sheet-nav"><button class="nav-back" data-close>${IC.chev}<span>${tab === 'customers' ? 'Customers' : 'Back'}</span></button><span></span><span></span></div>
    <div class="sheet-body" id="cu-body"><div class="spinner" role="status" aria-label="Loading"></div></div>`);
  el.classList.add('grouped');
  const evs = (await workEvents()).filter((e) => custKey(e.work.customer) === key).sort((a, b) => a.start - b.start);
  if (!sheets.includes(el)) return;
  const st = custStats(evs), { past, upcoming } = st;
  const pkgs = custPackages(key), pkgTotal = pkgs.reduce((a, p) => a + num(p.price), 0);
  const total = st.total + pkgTotal;
  const prodCount = {};
  past.forEach((e) => e.work.products.forEach((p) => { if (p.name) prodCount[p.name] = (prodCount[p.name] || 0) + (num(p.qty) || 1); }));
  const topProds = Object.entries(prodCount).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const visits = [...past].reverse();
  const row = (e, i, kind) => `<button class="row" data-${kind}="${i}" aria-label="${esc(longDate(e.start) + ', ' + evAria(e))}"><span>${fmtShort(e.start)} ${e.start.getFullYear()}${kind === 'u' && !e.allDay ? ' · ' + fmtTime(e.start) : ''}<span class="sub">${esc(svcNames(e.work) || e.title)}${e.work.products.length ? ' + ' + e.work.products.length + ' product(s)' : ''}</span>${isUnpaid(e) ? unpaidBadge : ''}</span>
      <span class="val">${money(workTotals(e.work).total)}</span></button>`;
  const ph = c.phone || '';
  $('#cu-body', el).innerHTML = `
    <div class="contact-head"><div class="big-avatar" aria-hidden="true">${esc(c.name.charAt(0).toUpperCase())}</div><h1>${esc(c.name)}</h1>
      ${st.last ? `<div class="last-visit">Last visit ${agoText(st.last)}</div>` : ''}
      <div class="actions">
        <button class="action" id="cu-book"><span aria-hidden="true">${IC.plus}</span>book</button>
        ${ph ? `<a class="action" href="${esc(telHref(ph))}"><span>${IC_PHONE}</span>call</a>
        <a class="action" href="${esc(waHref(ph))}" target="_blank" rel="noopener"><span>${IC_WA}</span>WhatsApp</a>` : ''}
      </div></div>
    <h2 class="group-label imp-label">IMPORTANT / ALLERGIES</h2>
    <div class="group imp-group"><textarea class="row-input imp-in" id="cu-imp" placeholder="e.g. Allergic to nuts, pregnant, sensitive skin" aria-label="Important or allergies">${esc(c.important || '')}</textarea></div>
    <div class="foot-note">Shown in red on her appointments.</div>
    <div class="group">
      <div class="row"><span>Visits</span><span class="val">${past.length}${upcoming.length ? `<span class="muted small">· ${upcoming.length} upcoming</span>` : ''}</span></div>
      <div class="row"><span>Total spent${pkgTotal ? '<span class="sub">incl. packages</span>' : ''}</span><span class="val">${money(total)}</span></div>
      <div class="row"><span>Average per visit</span><span class="val">${money(past.length ? total / past.length : 0)}</span></div>
      <div class="row"><span>First visit</span><span class="val">${st.first ? fmtShort(st.first) + ' ' + st.first.getFullYear() : '–'}</span></div>
      <div class="row"><span>Last visit</span><span class="val">${st.last ? fmtShort(st.last) + ' ' + st.last.getFullYear() : '–'}</span></div>
    </div>
    <div class="group"><input class="row-input" id="cu-phone" type="tel" value="${esc(ph)}" placeholder="Phone" aria-label="Phone"></div>
    <h2 class="group-label">NOTES</h2>
    <div class="group"><textarea class="row-input notes-in" id="cu-notes" placeholder="Skin type, preferences" aria-label="Notes">${esc(c.notes || '')}</textarea></div>
    ${MIC_TIP}
    <h2 class="group-label">PACKAGES</h2>
    <div id="cu-pkgs"></div>
    <h2 class="group-label">PHOTOS<span id="cu-ph-n"></span></h2>
    <div class="card ph-card" id="cu-photos"></div>
    ${upcoming.length ? `<h2 class="group-label">UPCOMING</h2><div class="group">${upcoming.map((e, i) => row(e, i, 'u')).join('')}</div>` : ''}
    ${topProds.length ? `<h2 class="group-label">PRODUCTS BOUGHT</h2><div class="group">${topProds.map(([n, q]) => `<div class="row"><span>${esc(n)}</span><span class="val">× ${q}</span></div>`).join('')}</div>` : ''}
    <h2 class="group-label">VISITS</h2>
    <div class="group">${visits.length ? visits.map((e, i) => row(e, i, 'i')).join('') : '<div class="row muted">No visits yet</div>'}</div>
    <div class="group cu-del-group"><button class="row center red" id="cu-del">Delete Customer</button></div>
    <div class="foot-note">Deleting removes ${esc(c.name)} from your customer list, with their notes and packages. Past appointments stay in Reports. Photos stay in your Google Drive.</div>`;
  const saveC = () => {
    if (!S.customers[key]) S.customers[key] = { name: c.name, lastVisit: null };
    const o = S.customers[key];
    o.phone = $('#cu-phone', el).value.trim(); o.notes = $('#cu-notes', el).value; o.important = $('#cu-imp', el).value.trim();
    saveSettings();
  };
  ['#cu-phone', '#cu-notes', '#cu-imp'].forEach((id) => { $(id, el).onchange = saveC; });
  $('#cu-book', el).onclick = () => { saveC(); openEditor(null, { work: true, customer: c.name, phone: $('#cu-phone', el).value.trim(), date: ymd(new Date()) }); };
  $$('#cu-body [data-i]', el).forEach((b) => b.onclick = () => openDetails(visits[+b.dataset.i]));
  $$('#cu-body [data-u]', el).forEach((b) => b.onclick = () => openDetails(upcoming[+b.dataset.u]));
  drawCustPkgs(key, el);
  drawCustPhotos(key, c.name, el);
  $('#cu-del', el).onclick = () => {
    const items = [[`Delete ${c.name}`, () => deleteCustomer(key, []).catch(handleErr)]];
    if (upcoming.length) items.push([`Delete ${c.name} and ${plural(upcoming.length, 'upcoming appointment')}`, () => deleteCustomer(key, upcoming).catch(handleErr)]);
    openMenu(items, `Delete ${c.name}? You can undo for a few seconds.`);
  };
}
async function deleteCustomer(key, upcoming) {
  const saved = S.customers[key] ? JSON.parse(JSON.stringify(S.customers[key])) : null;
  const name = (saved && saved.name) || key;
  // Remove upcoming appointments first (a repeating series is removed once, as a whole)
  const removed = [], seen = new Set();
  for (const ev of upcoming) {
    const id = ev.recurring && ev.seriesId ? ev.seriesId : ev.id;
    if (seen.has(ev.calId + '|' + id)) continue;
    seen.add(ev.calId + '|' + id);
    const url = evUrlOf(ev.calId, id);
    let full = ev.raw;
    try { full = await api(url); } catch (e) { if (e instanceof AuthPending) throw e; }
    await api(url, { method: 'DELETE' });
    removed.push([ev.calId, full]);
  }
  delete S.customers[key];
  S.deletedCustomers = S.deletedCustomers || {};
  S.deletedCustomers[key] = ymd(new Date());
  saveSettings(); invalidateCache(); closeAllSheets(); render();
  toast(`Deleted ${name}${removed.length ? ' and ' + plural(removed.length, 'appointment') : ''}`, 8000, { label: 'Undo', fn: async () => {
    try {
      if (saved) S.customers[key] = saved;
      if (S.deletedCustomers) delete S.deletedCustomers[key];
      saveSettings();
      for (const [calId, full] of removed) {
        try { await api(evUrlOf(calId, full.id), { method: 'PUT', json: { ...full, status: 'confirmed' } }); }
        catch (e) {
          if (e instanceof AuthPending) throw e;
          const copy = { ...full };
          ['id', 'etag', 'htmlLink', 'iCalUID', 'created', 'updated', 'creator', 'organizer', 'sequence', 'hangoutLink', 'conferenceData', 'status', 'kind'].forEach((k) => delete copy[k]);
          await api(`${CAL}/calendars/${encodeURIComponent(calId)}/events`, { method: 'POST', json: copy });
        }
      }
      invalidateCache(); toast(`${name} restored`); render();
    } catch (e) { handleErr(e); }
  } });
}
function drawCustPkgs(key, el) {
  const box = $('#cu-pkgs', el); if (!box) return;
  const list = custPackages(key);
  box.innerHTML = `${list.map((p, i) => { const st = pkgStatus(p); return `<div class="pkg-card${st.warn ? ' warn' : ''}">
      <div class="pkg-top"><b>${esc(p.name)}</b><span class="pkg-left">${esc(st.text)}</span></div>
      ${st.warn ? `<div class="pkg-warn">⚠ ${esc(st.expired ? 'Expired' : st.left === 0 ? 'All sessions used' : 'Only 1 session left')}</div>` : ''}
      <div class="pkg-meta">Bought ${esc(fmtShort(parseYmd(p.bought)))} ${esc(p.bought.slice(0, 4))} · ${money(p.price)}${p.payment ? ' · ' + esc(p.payment) : ''}${p.expires ? ` · ${st.expired ? 'expired' : 'expires'} ${esc(fmtShort(parseYmd(p.expires)))} ${esc(p.expires.slice(0, 4))}` : ''}</div>
      <div class="pr-btns"><button data-pe="${i}">Edit</button><button class="pr-del" data-pd="${i}">Delete</button></div></div>`; }).join('')}
    <button class="btn-fill pr-add" id="cu-pkg-add">+ Add package</button>`;
  $('#cu-pkg-add', box).onclick = () => openPackageEditor(key, null, () => drawCustPkgs(key, el));
  $$('[data-pe]', box).forEach((b) => b.onclick = () => openPackageEditor(key, list[+b.dataset.pe], () => drawCustPkgs(key, el)));
  $$('[data-pd]', box).forEach((b) => b.onclick = () => {
    const i = +b.dataset.pd, [gone] = list.splice(i, 1); saveSettings(); drawCustPkgs(key, el);
    toast(`Deleted ${gone.name}`, 6000, { label: 'Undo', fn: () => { list.splice(i, 0, gone); saveSettings(); drawCustPkgs(key, el); } });
  });
}
function openPackageEditor(key, pkg, done) {
  const c = S.customers[key] || (S.customers[key] = { name: key, phone: '', notes: '', lastVisit: null });
  const p = pkg ? { ...pkg } : { id: newId(), name: '', total: 10, price: '', bought: ymd(new Date()), expires: null, payment: '' };
  const el = pushSheet(`<div class="sheet-nav"><button class="nav-txt" data-close>Cancel</button><h1 class="sheet-title">${pkg ? 'Edit Package' : 'New Package'}<br><span class="muted">${esc(c.name)}</span></h1><button class="nav-txt bold" id="pk-save">${pkg ? 'Done' : 'Add'}</button></div>
    <div class="sheet-body">
      <div class="group"><input class="row-input" id="pk-name" value="${esc(p.name)}" placeholder="Package name, e.g. 10 Facials" aria-label="Package name" autocomplete="off"></div>
      <div class="chips"><span class="chips-l">Tap to fill in:</span>${['5 Facials', '10 Facials', '6 Treatments'].map((n) => `<button class="chip" data-pn="${esc(n)}">${esc(n)}</button>`).join('')}</div>
      <div class="group">
        <div class="row"><span>Sessions</span><span class="stepper"><button class="step" data-ps="-1" aria-label="Fewer sessions">−</button><input class="qty num-in" id="pk-total" inputmode="numeric" value="${esc(p.total)}" aria-label="Number of sessions"><button class="step" data-ps="1" aria-label="More sessions">+</button></span></div>
        <div class="row"><label for="pk-price">Price paid S$</label><input class="num-in wide" id="pk-price" inputmode="decimal" value="${esc(p.price)}" placeholder="0.00"></div>
        <div class="row"><label for="pk-bought">Date bought</label><span class="dt"><input type="date" id="pk-bought" value="${esc(p.bought)}"></span></div>
        <label class="row"><span>Has an expiry date</span><span class="switch"><input type="checkbox" id="pk-exp-on" ${p.expires ? 'checked' : ''}><i></i></span></label>
        <div class="row" id="pk-exp-row" ${p.expires ? '' : 'hidden'}><label for="pk-exp">Expires</label><span class="dt"><input type="date" id="pk-exp" value="${esc(p.expires || ymd(addDays(new Date(), 365)))}"></span></div>
      </div>
      <h2 class="group-label">PAID BY</h2>
      <div class="group"><div class="seg" id="pk-pay" role="group" aria-label="Payment method">${PAY_METHODS.map((m) => `<button data-p="${m}" class="${p.payment === m ? 'on' : ''}" aria-pressed="${p.payment === m}">${m}</button>`).join('')}</div></div>
      <div class="foot-note">The price counts as income on the date bought. Appointments that use a session show the service at S$0, so nothing is counted twice.</div>
    </div>`);
  el.classList.add('modal');
  $$('[data-pn]', el).forEach((b) => b.onclick = () => {
    $('#pk-name', el).value = b.dataset.pn; const n = parseInt(b.dataset.pn, 10); if (n) $('#pk-total', el).value = n;
  });
  $$('[data-ps]', el).forEach((b) => b.onclick = () => { const x = $('#pk-total', el); x.value = Math.max(1, (Math.round(num(x.value)) || 1) + Number(b.dataset.ps)); });
  $('#pk-exp-on', el).onchange = (e) => { $('#pk-exp-row', el).hidden = !e.target.checked; };
  $('#pk-pay', el).onclick = (e) => { const b = e.target.closest('[data-p]'); if (!b) return; p.payment = p.payment === b.dataset.p ? '' : b.dataset.p;
    $$('#pk-pay button', el).forEach((x) => { x.classList.toggle('on', x.dataset.p === p.payment); x.setAttribute('aria-pressed', x.dataset.p === p.payment); }); };
  $('#pk-save', el).onclick = () => {
    p.name = $('#pk-name', el).value.trim();
    if (!p.name) { toast('Please enter a package name'); $('#pk-name', el).focus(); return; }
    p.total = Math.max(1, Math.round(num($('#pk-total', el).value)) || 1);
    p.price = num($('#pk-price', el).value);
    p.bought = $('#pk-bought', el).value || ymd(new Date());
    p.expires = $('#pk-exp-on', el).checked ? ($('#pk-exp', el).value || null) : null;
    if (!Array.isArray(c.packages)) c.packages = [];
    const i = c.packages.findIndex((x) => x.id === p.id);
    if (i >= 0) c.packages[i] = p; else c.packages.push(p);
    saveSettings(); popSheet(); toast(pkg ? 'Package saved' : 'Package added');
    if (rep.data) { rep.data = null; rep.auto = true; }
    if (done) done();
  };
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
    .then((items) => { const l = items.map((e) => normEvent(e, workCalId())).filter((e) => e.work); computePkgUse(l); return l; });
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
  view.innerHTML = `<div class="page"><h1 class="large-title">Reports</h1>
    <div class="segmented">${presets.map(([k, l]) => `<button class="${rep.preset === k ? 'on' : ''}" data-p="${k}" aria-pressed="${rep.preset === k}">${l}</button>`).join('')}</div>
    <div class="group">
      <div class="row"><span>From</span><input class="row-date" type="date" id="r-from" value="${rep.from}"></div>
      <div class="row"><span>To</span><input class="row-date" type="date" id="r-to" value="${rep.to}"></div>
    </div>
    <div id="r-out"></div>
    <div id="r-unpaid"></div></div>`;
  // The report shows straight away and updates by itself when the dates change
  $$('[data-p]', view).forEach((b) => b.onclick = () => {
    rep.preset = b.dataset.p; const [a, c] = presetRange(rep.preset); rep.from = ymd(a); rep.to = ymd(c); rep.data = null; renderReports();
  });
  const changed = () => {
    rep.preset = ''; $$('[data-p]').forEach((b) => { b.classList.remove('on'); b.setAttribute('aria-pressed', 'false'); });
    if (rep.from && rep.to && rep.to >= rep.from) { rep.data = null; runReport().catch(handleErr); }
  };
  $('#r-from').onchange = (e) => { rep.from = e.target.value; changed(); };
  $('#r-to').onchange = (e) => { rep.to = e.target.value; changed(); };
  if (rep.data) drawReport(rep.data);
  else { rep.auto = false; runReport().catch(handleErr); }
  drawUnpaid().catch(handleErr);
}
// Money still owed: finished client appointments not marked as paid (any date)
async function drawUnpaid() {
  const box = $('#r-unpaid'); if (!box) return;
  if (!workHist) box.innerHTML = '<div class="spinner" role="status" aria-label="Loading"></div>';
  const list = (await workEvents()).filter((e) => isUnpaid(e)).sort((a, b) => b.start - a.start);
  if (tab !== 'reports' || !$('#r-unpaid')) return;
  const owed = list.reduce((a, e) => a + workTotals(e.work).total, 0);
  box.innerHTML = `<h2 class="group-label">UNPAID (ALL DATES)</h2>
    <div class="card unpaid-card">
      <div class="unpaid-total"><span>${list.length ? plural(list.length, 'appointment') + ' not paid' : 'Nothing owed'}</span><b>${money(owed)}</b></div>
      ${list.map((e, i) => `<button class="urow" data-u="${i}" aria-label="${esc(longDate(e.start) + ', ' + evAria(e))}"><span><b>${esc(evTitle(e))}</b><span class="sub">${fmtShort(e.start)} ${e.start.getFullYear()}${svcNames(e.work) ? ' · ' + esc(svcNames(e.work)) : ''}</span></span><b class="amount">${money(workTotals(e.work).total)}</b></button>`).join('')}
    </div>`;
  $$('#r-unpaid [data-u]').forEach((b) => b.onclick = () => openDetails(list[+b.dataset.u]));
}
async function runReport() {
  if (!rep.from || !rep.to || rep.to < rep.from) { toast('Please choose a valid date range'); return; }
  if (!$('#r-out .kpis')) $('#r-out').innerHTML = '<div class="spinner" role="status" aria-label="Loading report"></div>';
  const want = rep.from + '|' + rep.to; rep.want = want;
  const start = parseYmd(rep.from), end = addDays(parseYmd(rep.to), 1);
  const all = (await workEvents(end)).filter((e) => e.start < end);
  if (rep.want !== want) return;   // dates changed while loading; the newer run will draw
  rep.data = computeReport(all, start, end);
  addComparisons(rep.data, all, start, end);
  if (tab === 'reports' && $('#r-out')) drawReport(rep.data);
  preloadLibs();
}
// Packages bought in [start, end): income on the purchase date
function packageSales(start, end) {
  const out = [], a = ymd(start), b = ymd(end);
  Object.entries(S.customers).forEach(([k, c]) => (c && Array.isArray(c.packages) ? c.packages : []).forEach((p) => {
    if (p.bought && p.bought >= a && p.bought < b) out.push({ key: k, customer: c.name || k, name: p.name, price: num(p.price), date: parseYmd(p.bought), payment: p.payment || '' });
  }));
  return out.sort((x, y) => x.date - y.date);
}
function computeReport(all, start, end) {
  const firstVisit = {};
  all.forEach((e) => { const k = custKey(e.work.customer); if (!firstVisit[k] || e.start < firstVisit[k]) firstVisit[k] = e.start; });
  const evs = all.filter((e) => e.start >= start && e.start < end).sort((a, b) => a.start - b.start);
  const R = { from: start, to: addDays(end, -1), appts: evs.length, svc: 0, prod: 0, total: 0, units: 0, pkg: 0, pkgN: 0, pkgRows: [],
    customers: new Set(), newCust: new Set(), pay: {}, products: {}, services: {}, cust: {}, dow: Array(7).fill(0), dowCount: Array(7).fill(0),
    hours: Array(24).fill(0), hourV: Array(24).fill(0), rows: [], buckets: [], unpaid: 0, unpaidN: 0, pkgUsed: 0 };
  evs.forEach((e) => {
    const w = e.work, t = workTotals(w), k = custKey(w.customer);
    R.svc += t.svc; R.prod += t.prod; R.total += t.total; R.units += t.units;
    R.customers.add(k);
    if (w.packageId) R.pkgUsed++;
    if (firstVisit[k] && firstVisit[k] >= start) R.newCust.add(k);
    const pm = w.payment || (w.packageId && !t.total ? 'Package' : 'Not recorded'); R.pay[pm] = (R.pay[pm] || 0) + t.total;
    w.products.forEach((p) => { const n = p.name || 'Unnamed product'; const q = p.qty === '' || p.qty == null ? 1 : num(p.qty);
      R.products[n] = R.products[n] || { q: 0, v: 0 }; R.products[n].q += q; R.products[n].v += q * num(p.price); });
    w.services.forEach((s) => { const n = s.name || 'Unnamed service'; R.services[n] = R.services[n] || { q: 0, v: 0 }; R.services[n].q += 1; R.services[n].v += num(s.price); });
    R.cust[k] = R.cust[k] || { name: w.customer, n: 0, v: 0 }; R.cust[k].n++; R.cust[k].v += t.total;
    R.dow[e.start.getDay()] += t.total; R.dowCount[e.start.getDay()]++;
    if (!e.allDay) { R.hours[e.start.getHours()]++; R.hourV[e.start.getHours()] += t.total; }
    if (isUnpaid(e)) { R.unpaid += t.total; R.unpaidN++; }
    R.rows.push({ date: e.start, allDay: e.allDay, customer: w.customer, paid: w.paid, unpaid: isUnpaid(e), services: w.services.map((s) => s.name).filter(Boolean).join(', '),
      products: w.products.map((p) => `${p.name} ×${p.qty === '' || p.qty == null ? 1 : num(p.qty)}`).join(', '), svc: t.svc, prod: t.prod, total: t.total,
      payment: w.payment || (w.packageId ? 'Package' : '') });
  });
  // Package sales count as income on the day they were bought
  R.pkgRows = packageSales(start, end);
  R.pkgRows.forEach((p) => {
    R.pkg += p.price; R.pkgN++; R.total += p.price; R.customers.add(p.key);
    R.cust[p.key] = R.cust[p.key] || { name: p.customer, n: 0, v: 0 }; R.cust[p.key].v += p.price;
    const pm = p.payment || 'Not recorded'; R.pay[pm] = (R.pay[pm] || 0) + p.price;
  });
  // chart buckets
  const days = Math.round((end - start) / 864e5);
  const mode = days <= 31 ? 'day' : days <= 120 ? 'week' : 'month';
  const keyOf = (d) => mode === 'day' ? ymd(d) : mode === 'week' ? ymd(addDays(d, -((d.getDay() + 6) % 7))) : `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  const bmap = new Map();
  for (let d = new Date(start); d < end; d = addDays(d, 1)) { const k = keyOf(d); if (!bmap.has(k)) bmap.set(k, { k, d: new Date(d), v: 0 }); }
  evs.forEach((e) => { const b = bmap.get(keyOf(e.start)); if (b) b.v += workTotals(e.work).total; });
  R.pkgRows.forEach((p) => { const b = bmap.get(keyOf(p.date)); if (b) b.v += p.price; });
  R.buckets = [...bmap.values()]; R.mode = mode;
  R.nCust = R.customers.size; R.nNew = R.newCust.size;
  return R;
}
const shiftMonths = (d, n) => new Date(d.getFullYear(), d.getMonth() + n, d.getDate());
// This period vs the one before, and vs the same dates last year. A period still running is compared "so far".
function addComparisons(R, all, start, end) {
  const tomorrow = addDays(midnight(new Date()), 1);
  const effEnd = end > tomorrow && start < tomorrow ? tomorrow : end;
  const span = Math.round((effEnd - start) / 864e5);
  const wholeMonths = start.getDate() === 1 && end.getDate() === 1;
  const months = (end.getFullYear() - start.getFullYear()) * 12 + end.getMonth() - start.getMonth();
  const pStart = wholeMonths ? shiftMonths(start, -months) : addDays(start, -Math.round((end - start) / 864e5));
  const lyStart = shiftMonths(start, -12);
  const sum = (a, b) => { const x = computeReport(all, a, b); return { total: x.total, appts: x.appts, nCust: x.nCust, from: a, to: addDays(b, -1) }; };
  R.cmpSoFar = effEnd < end;
  R.cur = R.cmpSoFar ? sum(start, effEnd) : { total: R.total, appts: R.appts, nCust: R.nCust };
  R.prev = sum(pStart, addDays(pStart, span));
  R.ly = sum(lyStart, addDays(lyStart, span));
  // Income per month, last 12 months up to this report's end (or today)
  const last = R.to < new Date() ? R.to : new Date();
  R.trend = [];
  for (let i = 11; i >= 0; i--) {
    const a = new Date(last.getFullYear(), last.getMonth() - i, 1), b = new Date(a.getFullYear(), a.getMonth() + 1, 1);
    const v = all.filter((e) => e.start >= a && e.start < b).reduce((s, e) => s + workTotals(e.work).total, 0) + packageSales(a, b).reduce((s, p) => s + p.price, 0);
    R.trend.push({ d: a, v });
  }
}
const sortV = (o) => Object.entries(o).sort((a, b) => b[1].v - a[1].v);
function hbars(entries, fmt) {
  const max = Math.max(1, ...entries.map((e) => e[1]));
  return entries.map(([l, v, extra]) => `<div class="hbar"><div class="top"><span>${esc(l)}</span><b>${fmt(v)}${extra ? ` <span class="muted small">${extra}</span>` : ''}</b></div>
    <div class="track"><div class="fill" style="width:${(v / max * 100).toFixed(1)}%"></div></div></div>`).join('');
}
const pct = (a, b) => (b ? Math.round(a / b * 100) : 0);
// "▲ 12% more than last month (S$1,200.00)": arrow, colour AND words
function deltaHtml(cur, prev, fmt, label) {
  if (!prev) return cur ? `<span class="dl up"><span aria-hidden="true">▲ </span>Up from nothing ${esc(label)}</span>` : `<span class="dl same"><span aria-hidden="true">● </span>None ${esc(label)} either</span>`;
  const p = Math.round((cur - prev) / prev * 100);
  if (p === 0) return `<span class="dl same"><span aria-hidden="true">● </span>Same as ${esc(label)} (${fmt(prev)})</span>`;
  return `<span class="dl ${p > 0 ? 'up' : 'down'}"><span aria-hidden="true">${p > 0 ? '▲' : '▼'} </span>${Math.abs(p)}% ${p > 0 ? 'more' : 'less'} than ${esc(label)} (${fmt(prev)})</span>`;
}
const periodWord = (R) => {
  const d = Math.round((addDays(R.to, 1) - R.from) / 864e5);
  if (R.from.getDate() === 1 && addDays(R.to, 1).getDate() === 1) {
    const m = (R.to.getFullYear() - R.from.getFullYear()) * 12 + R.to.getMonth() - R.from.getMonth() + 1;
    return m === 1 ? 'last month' : m === 12 ? 'the year before' : `the ${m} months before`;
  }
  return `the ${d} days before`;
};
function compareCard(R) {
  if (!R.prev) return '';
  const fmtN = (n) => String(n), pw = periodWord(R);
  const row = (label, k, fmt) => `<div class="cmp-row"><div class="cmp-top"><span>${label}</span><b>${fmt(R.cur[k])}</b></div>
    ${deltaHtml(R.cur[k], R.prev[k], fmt, pw)}${deltaHtml(R.cur[k], R.ly[k], fmt, 'last year')}</div>`;
  return `<div class="card cmp"><h3>Compared with before</h3>
    ${R.cmpSoFar ? `<div class="muted small cmp-note">So far: ${esc(fmtShort(R.from))} to ${esc(fmtShort(addDays(new Date(), 0)))}, against the same number of days.</div>` : ''}
    ${row('Income', 'total', money)}${row('Appointments', 'appts', fmtN)}${row('Customers', 'nCust', fmtN)}</div>`;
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
  if (!R.appts && !R.pkgN) { out.innerHTML = `<div class="empty">No client appointments between ${fmtShort(R.from)} and ${fmtShort(R.to)}.</div>`; return; }
  const busiest = R.dow.map((v, i) => [DAYS[i], R.dowCount[i], money(v)]).filter((x) => x[1] > 0).sort((a, b) => b[1] - a[1]);
  const hours = R.hours.map((n, h) => [`${pad(h)}:00 – ${pad((h + 1) % 24)}:00`, n, money(R.hourV[h])]).filter((x) => x[1] > 0);
  const apptIncome = R.svc + R.prod;
  const share = [['Services', R.svc, pct(R.svc, R.total) + '%'], ['Products', R.prod, pct(R.prod, R.total) + '%']];
  if (R.pkg) share.push(['Packages sold', R.pkg, pct(R.pkg, R.total) + '%']);
  const nAppt = (n) => plural(n, 'appt');
  out.innerHTML = `
    <div class="r-head"><span class="muted small">${fmtDate(R.from)} – ${fmtDate(R.to)}</span>
      <button class="btn-fill x-top" id="x-xlsx-top">⬇ Export to Excel</button></div>
    <div class="kpis">
      <div class="kpi hero"><div class="l">Total income</div><div class="v">${money(R.total)}</div></div>
      <div class="kpi"><div class="l">Services</div><div class="v">${money(R.svc)}</div></div>
      <div class="kpi"><div class="l">Product sales</div><div class="v">${money(R.prod)}</div></div>
      ${R.pkgN ? `<div class="kpi wide"><div class="l">Packages sold</div><div class="v">${R.pkgN} · ${money(R.pkg)}</div></div>` : ''}
      <div class="kpi"><div class="l">Appointments</div><div class="v">${R.appts}</div></div>
      <div class="kpi"><div class="l">Customers</div><div class="v">${R.nCust}</div></div>
      <div class="kpi"><div class="l">New customers</div><div class="v">${R.nNew}</div></div>
      <div class="kpi"><div class="l">Returning customers</div><div class="v">${R.nCust - R.nNew}</div></div>
      <div class="kpi"><div class="l">Average per appointment</div><div class="v">${money(R.appts ? apptIncome / R.appts : 0)}</div></div>
      <div class="kpi"><div class="l">Average spend per customer</div><div class="v">${money(R.nCust ? R.total / R.nCust : 0)}</div></div>
      <div class="kpi"><div class="l">Products sold</div><div class="v">${+R.units.toFixed(2)}</div></div>
      <div class="kpi"><div class="l">Products share of income</div><div class="v">${pct(R.prod, R.total)}%</div></div>
      ${R.pkgUsed ? `<div class="kpi wide"><div class="l">Package sessions used</div><div class="v">${R.pkgUsed}</div></div>` : ''}
      <div class="kpi wide${R.unpaid ? ' warn' : ''}"><div class="l">Unpaid</div><div class="v">${money(R.unpaid)}</div></div>
    </div>
    ${compareCard(R)}
    <div class="card chart"><h3>Income by ${R.mode}</h3>${chartSvg(R)}</div>
    ${R.trend ? `<div class="card"><h3>Income per month (last 12 months)</h3>${hbars(R.trend.map((t) => [MONTHS[t.d.getMonth()].slice(0, 3) + ' ' + t.d.getFullYear(), t.v]), money)}</div>` : ''}
    <div class="card"><h3>Where the income comes from</h3>${hbars(share, money)}</div>
    ${Object.keys(R.services).length ? `<div class="card"><h3>Top services by income</h3>${hbars(sortV(R.services).slice(0, 8).map(([n, o]) => [n, o.v, '×' + o.q]), money)}</div>` : ''}
    ${Object.keys(R.products).length ? `<div class="card"><h3>Best-selling products</h3>${hbars(sortV(R.products).slice(0, 8).map(([n, o]) => [n, o.v, '×' + +o.q.toFixed(2)]), money)}</div>` : ''}
    <div class="card"><h3>Payment methods</h3>${hbars(Object.entries(R.pay).sort((a, b) => b[1] - a[1]), money)}</div>
    <div class="card"><h3>Top customers</h3>${hbars(sortV(R.cust).slice(0, 8).map(([, o]) => [o.name, o.v, o.n ? o.n + (o.n === 1 ? ' visit' : ' visits') : 'package']), money)}</div>
    ${busiest.length ? `<div class="card"><h3>Busiest days of the week</h3>${hbars(busiest, nAppt)}</div>` : ''}
    ${hours.length ? `<div class="card"><h3>Busiest hours</h3>${hbars(hours, nAppt)}</div>` : ''}
    ${R.pkgRows.length ? `<div class="card"><h3>Packages sold</h3>${R.pkgRows.map((p) => `<div class="cmp-top pk-row"><span>${esc(fmtShort(p.date))} · ${esc(p.customer)}<span class="muted small"> ${esc(p.name)}</span></span><b>${money(p.price)}</b></div>`).join('')}</div>` : ''}
    <div class="card"><h3>Appointments</h3><div style="overflow-x:auto"><table class="t">
      <tr><th>Date</th><th>Customer</th><th class="r">Total</th><th>Paid</th></tr>
      ${R.rows.map((r) => `<tr><td>${fmtShort(r.date)}</td><td>${esc(r.customer)}<div class="muted small">${esc([r.services, r.products].filter(Boolean).join(' + '))}</div></td><td class="r">${money(r.total)}</td><td>${esc(r.payment)}${r.unpaid ? unpaidBadge : ''}</td></tr>`).join('')}
    </table></div></div>
    <div class="two"><button class="btn primary" id="x-xlsx">Export Excel</button><button class="btn" id="x-pdf">Export PDF</button></div>`;
  $('#x-pdf').onclick = () => exportPdf(R).catch(handleErr);
  $('#x-xlsx').onclick = () => exportXlsx(R).catch(handleErr);
  $('#x-xlsx-top').onclick = () => exportXlsx(R).catch(handleErr);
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
/* ---------- Chinese (and other non-Latin) names in the PDF ----------
   jsPDF's built-in fonts only know Western letters. When a report has other characters, a font is
   loaded once: first a small Noto Sans SC subset kept with the app (≈9,500 common Chinese characters,
   simplified and traditional, plus Latin), and only if something is still missing, the full font from jsDelivr. */
const PDF_FONTS = [['fonts/NotoSansSC-subset.ttf?v=1', 'subset'],
  ['https://cdn.jsdelivr.net/npm/@expo-google-fonts/noto-sans-sc@0.4.4/400Regular/NotoSansSC_400Regular.ttf', 'full']];
const fontData = {};
// characters the built-in PDF font can show (Latin-1 + common punctuation)
const latinOnly = (s) => !/[^\u0000-\u00ff\u2013\u2014\u2018\u2019\u201a\u201c\u201d\u201e\u2020\u2021\u2022\u2026\u2030\u2039\u203a\u20ac\u2122]/.test(s);
async function fetchFont(url) {
  if (fontData[url]) return fontData[url];
  const res = await fetch(url);
  if (!res.ok) throw new Error('font ' + res.status);
  const bytes = new Uint8Array(await res.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return (fontData[url] = btoa(bin));
}
// Returns { font, missing } — font is null when the built-in one will do
async function pdfFont(doc, text) {
  if (latinOnly(text)) return { font: null, missing: '' };
  const chars = [...new Set([...text].filter((c) => !latinOnly(c) && !/\s/.test(c)))];
  let best = null;
  for (const [url, nm] of PDF_FONTS) {
    try {
      const b64 = await fetchFont(url), vfs = 'scal-' + nm + '.ttf', fam = 'SCal' + nm;
      doc.addFileToVFS(vfs, b64); doc.addFont(vfs, fam, 'normal'); doc.addFont(vfs, fam, 'bold');
      doc.setFont(fam, 'normal');
      const cm = (((doc.getFont().metadata || {}).cmap || {}).unicode || {}).codeMap || {};
      const missing = chars.filter((c) => !cm[c.codePointAt(0)]).join('');
      best = { font: fam, missing };
      if (!missing) return best;
    } catch (e) { console.warn('PDF font', nm, e); }
  }
  return best || { font: null, missing: chars.join(''), failed: true };
}
function reportText(R) {
  return [...R.rows.map((r) => [r.customer, r.services, r.products, r.payment].join(' ')),
    ...Object.keys(R.products), ...Object.keys(R.services), ...Object.values(R.cust).map((o) => o.name), ...Object.keys(R.pay),
    ...R.pkgRows.map((p) => p.customer + ' ' + p.name)].join(' ');
}
const cmpText = (cur, prev) => { if (!prev) return cur ? 'up from 0' : 'same (0)'; const p = Math.round((cur - prev) / prev * 100); return p === 0 ? 'same' : (p > 0 ? '+' : '−') + Math.abs(p) + '%'; };
async function exportPdf(R) {
  toast('Preparing PDF…');
  await loadPdfLibs();
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  const fnt = await pdfFont(doc, reportText(R));
  const font = fnt.font || 'helvetica';
  doc.setFont(font, 'normal');
  const accent = [184, 92, 116];
  doc.setFontSize(20); doc.setTextColor(...accent); doc.text('S_Cal – Income Report', 40, 50);
  doc.setFontSize(11); doc.setTextColor(90); doc.text(`${fmtDate(R.from)} to ${fmtDate(R.to)}`, 40, 70);
  const head = { fillColor: accent, font, fontStyle: 'bold' }, styles = { font };
  const T = (o) => doc.autoTable({ ...o, headStyles: head, styles: { ...styles, ...(o.styles || {}) } });
  T({ startY: 88, head: [['Summary', '']], theme: 'grid', columnStyles: { 1: { halign: 'right' } }, body: [
    ['Total income', money(R.total)], ['Services', money(R.svc)], ['Product sales', money(R.prod)],
    ...(R.pkgN ? [['Packages sold', `${R.pkgN} · ${money(R.pkg)}`]] : []),
    ['Appointments', R.appts], ['Customers', R.nCust], ['New customers', R.nNew], ['Returning customers', R.nCust - R.nNew],
    ['Average per appointment', money(R.appts ? (R.svc + R.prod) / R.appts : 0)], ['Average spend per customer', money(R.nCust ? R.total / R.nCust : 0)],
    ['Products sold (units)', +R.units.toFixed(2)], ['Products share of income', pct(R.prod, R.total) + '%'], ['Unpaid', money(R.unpaid)]] });
  if (R.prev) T({ head: [[R.cmpSoFar ? 'Compared (so far)' : 'Compared', 'This period', 'Before', 'Change', 'Last year', 'Change']],
    columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' } },
    body: [['Income', 'total', money], ['Appointments', 'appts', String], ['Customers', 'nCust', String]].map(([l, k, f]) =>
      [l, f(R.cur[k]), f(R.prev[k]), cmpText(R.cur[k], R.prev[k]), f(R.ly[k]), cmpText(R.cur[k], R.ly[k])]) });
  T({ head: [['Payment method', 'Amount']], columnStyles: { 1: { halign: 'right' } },
    body: Object.entries(R.pay).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, money(v)]) });
  if (R.trend) T({ head: [['Month', 'Income']], columnStyles: { 1: { halign: 'right' } }, body: R.trend.map((t) => [MONTHS[t.d.getMonth()] + ' ' + t.d.getFullYear(), money(t.v)]) });
  if (Object.keys(R.services).length) T({ head: [['Service', 'Count', 'Revenue']], columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' } },
    body: sortV(R.services).map(([n, o]) => [n, o.q, money(o.v)]) });
  if (Object.keys(R.products).length) T({ head: [['Product', 'Qty', 'Revenue']], columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' } },
    body: sortV(R.products).map(([n, o]) => [n, +o.q.toFixed(2), money(o.v)]) });
  if (R.pkgRows.length) T({ head: [['Date', 'Customer', 'Package', 'Price']], columnStyles: { 3: { halign: 'right' } },
    body: R.pkgRows.map((p) => [ymd(p.date), p.customer, p.name, money(p.price)]) });
  T({ head: [['Customer', 'Visits', 'Spent']], columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' } },
    body: sortV(R.cust).map(([, o]) => [o.name, o.n, money(o.v)]) });
  const busy = R.dowCount.map((n, i) => [DAYS[i], n, money(R.dow[i])]).filter((x) => x[1]);
  if (busy.length) T({ head: [['Weekday', 'Appointments', 'Income']], columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' } }, body: busy });
  const hrs = R.hours.map((n, h) => [`${pad(h)}:00`, n, money(R.hourV[h])]).filter((x) => x[1]);
  if (hrs.length) T({ head: [['Hour', 'Appointments', 'Income']], columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' } }, body: hrs });
  T({ head: [['Date', 'Customer', 'Services', 'Products', 'Total', 'Payment', 'Paid']], styles: { fontSize: 8 },
    columnStyles: { 4: { halign: 'right' } },
    body: R.rows.map((r) => [ymd(r.date) + (r.allDay ? '' : ' ' + hm(r.date)), r.customer, r.services, r.products, money(r.total), r.payment, r.paid ? 'Yes' : 'No']) });
  await shareFile(doc.output('blob'), `S_Cal_Report_${fileStamp(R)}.pdf`);
  if (fnt.missing) toast(fnt.failed ? 'Couldn’t load the font for Chinese names, so some names may not show in the PDF. Try again online, or use Export Excel.'
    : 'A few characters may not show in the PDF. Export Excel shows every name exactly.', 7000);
}
async function exportXlsx(R) {
  toast('Preparing Excel…');
  await loadScript(LIBS.xlsx);
  const X = window.XLSX, wb = X.utils.book_new();
  const summary = [['S_Cal – Income Report'], ['From', ymd(R.from)], ['To', ymd(R.to)], [],
    ['Total income (S$)', R.total], ['Services (S$)', R.svc], ['Product sales (S$)', R.prod], ['Packages sold', R.pkgN], ['Packages sold (S$)', R.pkg], ['Appointments', R.appts],
    ['Customers', R.nCust], ['New customers', R.nNew], ['Returning customers', R.nCust - R.nNew],
    ['Average per appointment (S$)', +(R.appts ? (R.svc + R.prod) / R.appts : 0).toFixed(2)], ['Average spend per customer (S$)', +(R.nCust ? R.total / R.nCust : 0).toFixed(2)],
    ['Products sold (units)', R.units], ['Products share of income (%)', pct(R.prod, R.total)], ['Unpaid (S$)', R.unpaid], [],
    ...(R.prev ? [[R.cmpSoFar ? 'Compared (so far)' : 'Compared', 'This period', 'Period before', 'Same period last year'],
      ['Income (S$)', R.cur.total, R.prev.total, R.ly.total], ['Appointments', R.cur.appts, R.prev.appts, R.ly.appts], ['Customers', R.cur.nCust, R.prev.nCust, R.ly.nCust], []] : []),
    ['Payment method', 'Amount (S$)'], ...Object.entries(R.pay).map(([k, v]) => [k, v])];
  X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet(summary), 'Summary');
  X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([['Date', 'Time', 'Customer', 'Services', 'Services (S$)', 'Products', 'Products (S$)', 'Total (S$)', 'Payment', 'Paid'],
    ...R.rows.map((r) => [ymd(r.date), r.allDay ? '' : hm(r.date), r.customer, r.services, r.svc, r.products, r.prod, r.total, r.payment, r.paid ? 'Yes' : 'No'])]), 'Appointments');
  X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([['Product', 'Qty', 'Revenue (S$)'], ...sortV(R.products).map(([n, o]) => [n, o.q, o.v])]), 'Products');
  X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([['Service', 'Count', 'Revenue (S$)'], ...sortV(R.services).map(([n, o]) => [n, o.q, o.v])]), 'Services');
  X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([['Customer', 'Visits', 'Spent (S$)'], ...sortV(R.cust).map(([, o]) => [o.name, o.n, o.v])]), 'Customers');
  X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([['Date', 'Customer', 'Package', 'Price (S$)', 'Payment'], ...R.pkgRows.map((p) => [ymd(p.date), p.customer, p.name, p.price, p.payment])]), 'Packages');
  if (R.trend) X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([['Month', 'Income (S$)'], ...R.trend.map((t) => [`${t.d.getFullYear()}-${pad(t.d.getMonth() + 1)}`, t.v])]), 'Monthly');
  const buf = X.write(wb, { bookType: 'xlsx', type: 'array' });
  await shareFile(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `S_Cal_Report_${fileStamp(R)}.xlsx`);
}


/* ---------- Settings view ---------- */
let diagTaps = 0, diagShown = false;
function renderSettings() {
  setNav('', '');
  const writable = cals.filter((c) => c.writable);
  const d = displayPrefs();
  const nSvc = S.services.filter((x) => x.name).length, nProd = S.products.filter((x) => x.name).length;
  $('#view').innerHTML = `<div class="page"><h1 class="large-title">Settings</h1>
    <h2 class="group-label">TEXT AND COLOURS</h2>
    <div class="group">
      <div class="row col"><span id="ts-l">Text size</span>
        <div class="ts-pick" role="radiogroup" aria-labelledby="ts-l">${TEXT_SIZES.map(([k, l, px]) =>
          `<button role="radio" aria-checked="${d.textSize === k}" class="${d.textSize === k ? 'on' : ''}" data-ts="${k}"><span style="font-size:${px * 1.1}px" aria-hidden="true">Aa</span>${l}</button>`).join('')}</div></div>
      <label class="row"><span>High contrast<span class="sub">Black text on white, thick borders</span></span>
        <span class="switch"><input type="checkbox" id="s-hc" ${d.contrast ? 'checked' : ''}><i></i></span></label>
    </div>
    <div class="foot-note">Saved on this phone and in your Google account.</div>

    <h2 class="group-label">REMINDERS ON THIS IPHONE</h2>
    <div id="push-box"></div>

    <h2 class="group-label">SERVICES AND PRODUCTS</h2>
    <div class="group">
      <button class="row" id="s-presets"><span>Services &amp; prices<span class="sub">${plural(nSvc, 'service')} · ${plural(nProd, 'product')}</span></span>${IC.chev.replace('class="chev"', 'class="chev fwd"')}</button>
    </div>

    <h2 class="group-label">CUSTOMERS</h2>
    <div class="group">
      <button class="row" id="s-export-cust"><span>Export customer list (Excel)<span class="sub">Name, phone, notes, visits, total spent</span></span>${IC.chev.replace('class="chev"', 'class="chev fwd"')}</button>
      <button class="row" id="s-rebuild"><span>Rebuild customer list from calendar</span></button>
    </div>

    <h2 class="group-label">HAVEN’T VISITED LATELY</h2>
    <div class="group">
      <div class="row col"><span id="wb-l">Show a customer after this many weeks without a visit (and nothing booked)</span><span class="stepper wb-step"><button class="step" data-wbs="-1" aria-label="Fewer weeks">−</button><input class="qty num-in" id="s-wb-weeks" inputmode="numeric" value="${winbackWeeks()}" aria-labelledby="wb-l"><button class="step" data-wbs="1" aria-label="More weeks">+</button><span class="wb-unit">weeks</span></span></div>
      <div class="row col"><label for="s-wb-msg">WhatsApp message</label><textarea class="row-input notes-in boxed" id="s-wb-msg">${esc(winbackTemplate())}</textarea>
        <span class="sub">{name} is replaced by the customer’s name.</span>
        <button class="btn wb-reset" id="s-wb-reset">Use the standard message</button></div>
    </div>

    <h2 class="group-label">PHOTOS</h2>
    <div class="group"><div class="row"><span>Customer photos<span class="sub">${hasPhotoScope() ? 'Saved in your Google Drive, folder “S_Cal Photos”' : 'Not allowed yet'}</span></span>
      ${hasPhotoScope() ? '<span class="val ok-text">✓ On</span>' : '<button class="btn small-btn" data-allow-photos>Allow</button>'}</div></div>

    <h2 class="group-label">SHOW CALENDARS</h2>
    <div class="group">${cals.map((c) => `<label class="row"><span><i class="cdot" style="background:${esc(strong(c.id === workCalId() ? CLIENT_COLOR : c.color))}"></i>${esc(c.name)}</span>
      <span class="switch"><input type="checkbox" data-cal="${esc(c.id)}" ${visibleCalIds().includes(c.id) ? 'checked' : ''} ${c.id === workCalId() ? 'disabled' : ''}><i></i></span></label>`).join('') || '<div class="row muted">No calendars found</div>'}</div>

    <h2 class="group-label">DEFAULTS</h2>
    <div class="group">
      <div class="row"><label for="s-work">Client appointments go to</label><select class="row-select" id="s-work">${writable.map((c) => `<option value="${esc(c.id)}"${c.id === workCalId() ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
      <div class="row"><label for="s-rem">Default alert</label><select class="row-select" id="s-rem">${REMINDERS.map(([v, l]) => `<option value="${v}"${S.reminder === v ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
    </div>

    <h2 class="group-label">ACCOUNT</h2>
    <div class="group"><div class="row"><span>Google account</span><span class="val muted small">${esc(store.get('email', ''))}</span></div>
      <button class="row center red" id="s-out">Sign Out</button></div>
    <div id="diag"></div>
    <div class="foot-note">S_Cal keeps everything in your own Google account: appointments in Google Calendar, saved lists in a hidden Google Drive folder.</div>
    <button class="foot-note version" id="s-ver">S_Cal version ${APP_VERSION}</button></div>`;
  $('#s-out').onclick = signOut;
  drawPushBox();
  bindAllow($('#view'), { type: 'settings' });
  const wbw = $('#s-wb-weeks');
  const setW = (v) => { S.winback = { ...(S.winback || {}), weeks: Math.max(1, Math.min(52, Math.round(num(v)) || 6)) }; wbw.value = S.winback.weeks; saveSettings(); };
  wbw.onchange = () => setW(wbw.value);
  $$('[data-wbs]').forEach((b) => b.onclick = () => setW(winbackWeeks() + Number(b.dataset.wbs)));
  $('#s-wb-msg').oninput = (e) => { S.winback = { ...(S.winback || {}), template: e.target.value }; saveSettings(); };
  $('#s-wb-reset').onclick = () => { S.winback = { ...(S.winback || {}), template: '' }; $('#s-wb-msg').value = WB_TEMPLATE; saveSettings(); toast('Standard message restored'); };
  $$('[data-ts]').forEach((b) => b.onclick = () => { setDisplay({ textSize: b.dataset.ts }); renderSettings(); toast('Text size: ' + b.textContent.replace('Aa', '')); });
  $('#s-hc').onchange = (e) => { setDisplay({ contrast: e.target.checked }); renderSettings(); };
  $('#s-presets').onclick = openPresets;
  $('#s-export-cust').onclick = () => exportCustomers().catch(handleErr);
  $$('[data-cal]').forEach((cb) => cb.onchange = () => {
    const set = new Set(S.visibleCals || []); cb.checked ? set.add(cb.dataset.cal) : set.delete(cb.dataset.cal);
    S.visibleCals = [...set]; saveSettings(); invalidateCache(); syncPushPrefs();
  });
  $('#s-work').onchange = (e) => { S.workCal = e.target.value; saveSettings(); invalidateCache(); syncPushPrefs(); renderSettings(); };
  $('#s-rem').onchange = (e) => { S.reminder = Number(e.target.value); saveSettings(); toast('Saved'); };
  $('#s-rebuild').onclick = () => rebuildCustomers().catch(handleErr);
  // Hidden: tap the version line 5 times to show Diagnostics
  $('#s-ver').onclick = () => { if (++diagTaps >= 5) { diagShown = true; drawDiag(); } };
  if (diagShown) drawDiag();
}
function drawPushBox() {
  const box = $('#push-box'); if (!box) return;
  const sup = pushSupport(), on = pushOn() && !!store.get('sid');
  if (!sup.ok && sup.soon) {
    box.innerHTML = `<div class="group"><div class="row"><span>Reminders<span class="sub">${esc(sup.why)} For now, alerts come from the Google Calendar app.</span></span></div></div>`;
    return;
  }
  const sum = /^\d\d:\d\d$/.test(S.dailySummary || '');
  const prim = (cals.find((c) => c.primary) || {}).id;
  box.innerHTML = `<div class="group push-group">
    <div class="row"><span><b>${on ? 'Reminders are ON' : 'Reminders are off'}</b><span class="sub">${on ? 'S_Cal will remind you before appointments, using each event’s Alert time.' : sup.ok ? 'Get a notification before each appointment.' : esc(sup.why)}</span></span><span class="push-dot ${on ? 'on' : ''}" aria-hidden="true"></span></div>
    ${sup.ok ? `<button class="row center ${on ? 'red' : 'push-on'}" id="p-toggle">${on ? 'Turn off reminders' : 'Turn on reminders'}</button>` : ''}
    ${on ? '<button class="row center push-test" id="p-test">Send a test notification</button>' : ''}
  </div>
  <div class="foot-note">Works when S_Cal is opened from its Home Screen icon, on iOS 16.4 or newer. If the iPhone Calendar app also shows this Google calendar, you may get two alerts: turn off its alerts in iPhone Settings → Calendar.</div>
  ${on ? `<h2 class="group-label">MORNING SUMMARY</h2>
  <div class="group">
    <label class="row"><span>Daily summary of the day<span class="sub">One notification listing the day’s appointments</span></span><span class="switch"><input type="checkbox" id="p-sum" ${sum ? 'checked' : ''}><i></i></span></label>
    ${sum ? `<div class="row"><label for="p-sum-t">Time</label><span class="dt"><input type="time" id="p-sum-t" value="${esc(S.dailySummary)}"></span></div>` : ''}
  </div>
  <h2 class="group-label">REMIND ME ABOUT</h2>
  <div class="group">${cals.map((c) => { const fixed = c.id === workCalId() || c.id === prim; return `<label class="row"><span><i class="cdot" style="background:${esc(strong(c.id === workCalId() ? CLIENT_COLOR : c.color))}"></i>${esc(c.id === workCalId() ? 'Client appointments' : c.name)}</span>
    <span class="switch"><input type="checkbox" data-pcal="${esc(c.id)}" ${fixed || pushCalIds().includes(c.id) ? 'checked' : ''} ${fixed ? 'disabled' : ''}><i></i></span></label>`; }).join('')}</div>` : ''}`;
  const t = $('#p-toggle', box);
  if (t) t.onclick = () => {
    t.disabled = true;
    (on ? disablePush() : enablePush()).finally(() => { if (tab === 'settings') drawPushBox(); });
  };
  const ts = $('#p-test', box); if (ts) ts.onclick = () => testPush();
  const sw = $('#p-sum', box);
  if (sw) sw.onchange = () => { S.dailySummary = sw.checked ? (S.dailySummaryLast || '08:00') : null; saveSettings(); syncPushPrefs(); drawPushBox(); };
  const st = $('#p-sum-t', box);
  if (st) st.onchange = () => { if (!st.value) return; S.dailySummary = st.value; S.dailySummaryLast = st.value; saveSettings(); syncPushPrefs(); toast('Morning summary at ' + st.value); };
  $$('[data-pcal]', box).forEach((cb) => cb.onchange = () => {
    const set = new Set(pushCalIds()); cb.checked ? set.add(cb.dataset.pcal) : set.delete(cb.dataset.pcal);
    S.pushCals = [...set]; saveSettings(); syncPushPrefs();
  });
}
function drawDiag() {
  const box = $('#diag'); if (!box) return;
  const recent = store.get('errRecent', []).slice(-8).reverse(), waiting = store.get('errq', []).length;
  box.innerHTML = `<h2 class="group-label">DIAGNOSTICS</h2><div class="group">
    ${recent.length ? recent.map((e) => `<div class="row col diag-row"><span class="small"><b>${esc(e.time.replace('T', ' ').slice(0, 16))}</b> · ${esc(e.view || '')} · v${esc(e.version)}</span><span class="small">${esc(e.message)}</span></div>`).join('')
      : '<div class="row muted">No errors recorded on this phone</div>'}
    <div class="row"><span class="small muted">${waiting ? waiting + ' waiting to upload' : 'All uploaded to errors.json in Drive'}</span></div>
    <button class="row center red-text" id="diag-copy">Copy</button>
  </div>`;
  $('#diag-copy').onclick = async () => {
    const txt = JSON.stringify({ app: 'S_Cal', version: APP_VERSION, ua: navigator.userAgent, errors: store.get('errRecent', []) }, null, 2);
    try { await navigator.clipboard.writeText(txt); toast('Copied'); }
    catch { const t = document.createElement('textarea'); t.value = txt; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); toast('Copied'); }
  };
}

/* ---------- Services & prices (editable presets) ---------- */
function openPresets() {
  const el = pushSheet(`<div class="sheet-nav"><button class="nav-back" data-close>${IC.chev}<span>Settings</span></button><h1 class="sheet-title">Services &amp; prices</h1><span></span></div>
    <div class="sheet-body" id="pr-body"></div>`);
  el.classList.add('grouped');
  // drop blank entries when leaving
  $('[data-close]', el).onclick = () => { ['services', 'products'].forEach((k) => { S[k] = S[k].filter((x) => String(x.name || '').trim()); }); saveSettings(); popSheet(); if (tab === 'settings') renderSettings(); };
  const draw = (focus) => {
    const card = (key, x, i, n) => `<div class="preset" data-k="${key}" data-i="${i}">
      <input class="pr-name" data-f="name" value="${esc(x.name)}" placeholder="${key === 'services' ? 'Service name' : 'Product name'}" aria-label="${key === 'services' ? 'Service' : 'Product'} ${i + 1} name" autocomplete="off">
      <div class="pr-nums">
        <label class="pr-f"><span>Price S$</span><input data-f="price" inputmode="decimal" value="${x.price != null ? esc(x.price) : ''}" placeholder="0.00"></label>
        ${key === 'services' ? `<label class="pr-f"><span>Minutes</span><input data-f="duration" inputmode="numeric" value="${esc(x.duration || 60)}"></label>` : ''}
      </div>
      <div class="pr-btns">
        <button class="pr-move" data-mv="-1" ${i === 0 ? 'disabled' : ''} aria-label="Move ${esc(x.name || 'item')} up">▲ Up</button>
        <button class="pr-move" data-mv="1" ${i === n - 1 ? 'disabled' : ''} aria-label="Move ${esc(x.name || 'item')} down">▼ Down</button>
        <button class="pr-del" data-del aria-label="Delete ${esc(x.name || 'item')}">Delete</button>
      </div></div>`;
    const sec = (key, label, add) => `<h2 class="group-label">${label}</h2>
      ${S[key].length ? S[key].map((x, i) => card(key, x, i, S[key].length)).join('') : `<div class="foot-note">None yet.</div>`}
      <button class="btn-fill pr-add" data-add="${key}">+ ${add}</button>`;
    $('#pr-body', el).innerHTML = `<div class="foot-note">These appear as quick buttons when you add an appointment. Picking one fills in the price and the end time.</div>
      ${sec('services', 'SERVICES', 'Add service')}${sec('products', 'PRODUCTS', 'Add product')}`;
    if (focus) { const f = $(focus, el); if (f) f.focus(); }
  };
  draw();
  const body = $('#pr-body', el);
  body.oninput = (e) => {
    const c = e.target.closest('.preset'), f = e.target.dataset.f; if (!c || !f) return;
    const x = S[c.dataset.k][+c.dataset.i];
    if (f === 'name') x.name = e.target.value;
    if (f === 'price') x.price = String(e.target.value).trim() === '' ? null : num(e.target.value);
    if (f === 'duration') x.duration = Math.max(5, Math.min(600, Math.round(num(e.target.value)) || 60));
    saveSettings();
  };
  body.onclick = (e) => {
    const add = e.target.closest('[data-add]');
    if (add) {
      const k = add.dataset.add; S[k].push(k === 'services' ? { name: '', price: null, lastPrice: null, duration: 60 } : { name: '', price: null, lastPrice: null });
      draw(`.preset[data-k=${k}][data-i="${S[k].length - 1}"] .pr-name`); return;
    }
    const c = e.target.closest('.preset'); if (!c) return;
    const k = c.dataset.k, i = +c.dataset.i, list = S[k];
    const mv = e.target.closest('[data-mv]');
    if (mv) {
      const j = i + Number(mv.dataset.mv); if (j < 0 || j >= list.length) return;
      [list[i], list[j]] = [list[j], list[i]]; saveSettings();
      draw(`.preset[data-k=${k}][data-i="${j}"] [data-mv="${mv.dataset.mv}"]:not([disabled]), .preset[data-k=${k}][data-i="${j}"] .pr-name`);
      return;
    }
    if (e.target.closest('[data-del]')) {
      const [gone] = list.splice(i, 1); saveSettings(); draw();
      toast(`Deleted ${gone.name || 'item'}`, 6000, { label: 'Undo', fn: () => { list.splice(i, 0, gone); saveSettings(); draw(); } });
    }
  };
}

/* ---------- Customer list export (Excel) ---------- */
async function exportCustomers() {
  toast('Preparing Excel…');
  const [evs] = await Promise.all([workEvents(), loadScript(LIBS.xlsx)]);
  const by = {};
  evs.forEach((e) => { const k = custKey(e.work.customer); if (k) (by[k] = by[k] || []).push(e); });
  const keys = new Set([...Object.keys(S.customers).filter((k) => S.customers[k] && S.customers[k].name), ...Object.keys(by)].filter((k) => !isDeletedCust(k)));
  const rows = [...keys].map((k) => {
    const c = S.customers[k] || {}, list = (by[k] || []).sort((a, b) => a.start - b.start), st = custStats(list);
    const name = c.name || (list[0] && list[0].work.customer) || k;
    const pk = custPackages(k);
    return [name, c.phone || (list.find((e) => e.work.phone) || { work: {} }).work.phone || '', c.important || '', c.notes || '',
      st.first ? ymd(st.first) : '', st.last ? ymd(st.last) : '', st.past.length, +(st.total + pk.reduce((a, p) => a + num(p.price), 0)).toFixed(2), st.upcoming.length,
      pk.map((p) => `${p.name} (${pkgStatus(p).text})`).join('; ')];
  }).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const X = window.XLSX, wb = X.utils.book_new();
  const ws = X.utils.aoa_to_sheet([['Name', 'Phone', 'Important / allergies', 'Notes', 'First visit', 'Last visit', 'Visits', 'Total spent (S$)', 'Upcoming', 'Packages'], ...rows]);
  ws['!cols'] = [{ wch: 24 }, { wch: 14 }, { wch: 28 }, { wch: 36 }, { wch: 12 }, { wch: 12 }, { wch: 8 }, { wch: 14 }, { wch: 10 }, { wch: 30 }];
  X.utils.book_append_sheet(wb, ws, 'Customers');
  const buf = X.write(wb, { bookType: 'xlsx', type: 'array' });
  await shareFile(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `S_Cal_Customers_${ymd(new Date())}.xlsx`);
}
async function rebuildCustomers() {
  toast('Scanning calendar…');
  const evs = (await workEvents()).filter((e) => e.work.customer && !isDeletedCust(custKey(e.work.customer)));
  evs.forEach((e) => {
    rememberCustomer(e.work.customer, e.work.phone, e.start <= new Date() ? ymd(e.start) : null);
    e.work.services.forEach((s) => rememberItem('services', s.name, null));
    e.work.products.forEach((p) => rememberItem('products', p.name, null));
  });
  saveSettings(); toast(`Done: ${Object.keys(S.customers).length} customers`); renderSettings();
}

/* ---------- Customer photos (her own Google Drive, folder "S_Cal Photos", drive.file scope) ----------
   Photos are uploaded straight from the phone to her Drive and only ever shown from there.
   Nothing is cached outside this browser tab's memory. */
const PHOTO_FIELDS = 'id,name,createdTime,thumbnailLink,appProperties';
const PHOTO_LABELS = ['Before', 'After', 'Other'];
// appProperties allow 124 bytes per key + value, so long (or Chinese) names are shortened the same way every time
function photoCustKey(key) {
  let out = '';
  for (const ch of String(key)) { if (new TextEncoder().encode(out + ch).length > 100) break; out += ch; }
  return out;
}
const qEsc = (v) => String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const photoBlobs = new Map();       // file id -> blob: URL (this session only)
let photoIdx = null;                // { all: [files], byCust: {key: n} }
const photoCounts = () => store.get('photoCounts', {});
async function listPhotos(q) {
  let out = [], pt = '';
  do {
    const r = await api(`${DRIVE}/files?q=${encodeURIComponent(q + " and trashed=false")}&orderBy=createdTime&pageSize=200&spaces=drive&fields=${encodeURIComponent('nextPageToken,files(' + PHOTO_FIELDS + ')')}` + (pt ? '&pageToken=' + encodeURIComponent(pt) : ''));
    out = out.concat(r.files || []); pt = r.nextPageToken;
  } while (pt);
  return out.sort((a, b) => (photoDate(a) + a.createdTime).localeCompare(photoDate(b) + b.createdTime));
}
const photoDate = (f) => (f.appProperties && f.appProperties.date) || String(f.createdTime || '').slice(0, 10);
const custPhotos = (key) => listPhotos(`appProperties has { key='scalCust' and value='${qEsc(photoCustKey(key))}' }`);
const eventPhotos = (id) => listPhotos(`appProperties has { key='scalEvent' and value='${qEsc(id)}' }`);
// Count per customer (for the Customers list); only when she has allowed photos
async function loadPhotoIndex(force) {
  if (!hasPhotoScope()) return null;
  if (photoIdx && !force) return photoIdx;
  const all = await listPhotos("appProperties has { key='scalApp' and value='1' }");
  const byCust = {};
  all.forEach((f) => { const k = f.appProperties && f.appProperties.scalCust; if (k) byCust[k] = (byCust[k] || 0) + 1; });
  photoIdx = { all, byCust }; store.set('photoCounts', byCust);
  return photoIdx;
}
async function photoFolder() {
  if (S.photoFolder) return S.photoFolder;
  const r = await api(`${DRIVE}/files?spaces=drive&q=${encodeURIComponent("appProperties has { key='scalFolder' and value='1' } and mimeType='application/vnd.google-apps.folder' and trashed=false")}&fields=files(id)`);
  let id = r.files && r.files.length ? r.files[0].id : null;
  if (!id) id = (await api(`${DRIVE}/files?fields=id`, { method: 'POST', json: { name: 'S_Cal Photos', mimeType: 'application/vnd.google-apps.folder', appProperties: { scalFolder: '1' } } })).id;
  S.photoFolder = id; saveSettings();
  return id;
}
// Max 1600 px JPEG. Browsers draw photos the right way up (EXIF orientation) when they come from an <img>.
async function downscale(file, max = 1600, quality = 0.8) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(Object.assign(new Error('S_Cal can’t read this file. Please choose a photo.'), { shown: false })); i.src = url; });
    const w0 = img.naturalWidth, h0 = img.naturalHeight, r = Math.min(1, max / Math.max(w0, h0, 1));
    const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w0 * r)); c.height = Math.max(1, Math.round(h0 * r));
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', quality));
    if (!blob) throw new Error('Could not prepare the photo');
    return blob;
  } finally { URL.revokeObjectURL(url); }
}
const safeName = (s) => String(s).replace(/[\\/:*?"<>|\n\r]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
async function uploadPhoto(blob, { key, name, evId, date, label }) {
  const folder = await photoFolder();
  const meta = {
    name: safeName(`${name} ${date}${label ? ' ' + label : ''}`) + '.jpg', mimeType: 'image/jpeg', parents: [folder],
    appProperties: { scalApp: '1', scalCust: photoCustKey(key), date, ...(label ? { label: label.slice(0, 40) } : {}), ...(evId ? { scalEvent: evId.slice(0, 100) } : {}) }
  };
  const b = 'scalp' + Date.now();
  const body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: image/jpeg\r\n\r\n`, blob, `\r\n--${b}--`]);
  try {
    return await api(`${DRIVE_UP}/files?uploadType=multipart&fields=${encodeURIComponent(PHOTO_FIELDS)}`, { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body });
  } catch (e) {
    if (e.status === 404 && S.photoFolder) { S.photoFolder = null; return uploadPhoto(blob, { key, name, evId, date, label }); }  // folder deleted in Drive
    throw e;
  }
}
async function photoUrl(id) {
  if (photoBlobs.has(id)) return photoBlobs.get(id);
  const blob = await api(`${DRIVE}/files/${encodeURIComponent(id)}?alt=media`, { as: 'blob' });
  const u = URL.createObjectURL(blob); photoBlobs.set(id, u); return u;
}
// Thumbnails: Drive's thumbnail if the phone may load it, otherwise the photo itself (fetched with her sign-in)
function bindThumbs(root) {
  $$('img[data-pid]', root).forEach((img) => {
    const id = img.dataset.pid;
    const full = () => { img.onerror = null; photoUrl(id).then((u) => { img.src = u; }).catch(() => { img.alt = 'Photo could not load'; img.classList.add('broken'); }); };
    if (photoBlobs.has(id) || !img.dataset.thumb) { full(); return; }
    img.onerror = full; img.src = img.dataset.thumb;
  });
}
const thumbHtml = (f, i, label) => `<button class="ph-tile" data-pi="${i}" aria-label="${esc(label || 'Photo')} ${esc(fmtShort(parseYmd(photoDate(f))))}, open">
  <img data-pid="${esc(f.id)}" ${f.thumbnailLink ? `data-thumb="${esc(f.thumbnailLink)}"` : ''} alt="" referrerpolicy="no-referrer">
  <span class="ph-cap">${esc((f.appProperties && f.appProperties.label) || '')}${f.appProperties && f.appProperties.label ? ' · ' : ''}${esc(fmtShort(parseYmd(photoDate(f))))}</span></button>`;
// She hasn't allowed S_Cal to save files in Drive yet: one more Google screen
function photoAccessHtml() {
  return `<div class="ph-allow"><p>To keep photos, S_Cal needs your OK to save them in your own Google Drive (folder “S_Cal Photos”). Only S_Cal’s own files are touched.</p>
    <button class="btn-fill" data-allow-photos>Allow photos</button></div>`;
}
function bindAllow(root, after) {
  $$('[data-allow-photos]', root).forEach((b) => b.onclick = () => {
    store.set('pendingOpen', { ...after, ts: Date.now() });
    startAuth(false, { consent: true }).catch(handleErr);
  });
}
// The Photos section on a customer page (key = customer key)
async function drawCustPhotos(key, name, el) {
  const box = $('#cu-photos', el); if (!box) return;
  const head = $('#cu-ph-n', el);
  if (!hasPhotoScope() && grantedScopes() != null) { box.innerHTML = photoAccessHtml(); bindAllow(box, { type: 'customer', key }); return; }
  box.innerHTML = '<div class="spinner" role="status" aria-label="Loading photos"></div>';
  let files;
  try { files = await custPhotos(key); }
  catch (e) {
    if (e.scope || e.status === 403) { store.set('scopes', String(grantedScopes() || '').replace(PHOTO_SCOPE, '')); box.innerHTML = photoAccessHtml(); bindAllow(box, { type: 'customer', key }); return; }
    if (e instanceof AuthPending) return;
    box.innerHTML = '<div class="empty">Couldn’t load photos. Check your internet connection.</div>'; return;
  }
  if (!sheets.includes(el)) return;
  const counts = photoCounts(); counts[photoCustKey(key)] = files.length; store.set('photoCounts', counts);
  if (head) head.textContent = files.length ? ` (${files.length})` : '';
  box.innerHTML = `<button class="btn-fill ph-add" id="cu-ph-add">📷 Add photo</button>
    ${files.length ? `<div class="ph-grid">${files.map((f, i) => thumbHtml(f, i, f.appProperties && f.appProperties.label)).join('')}</div>` : '<div class="empty small">No photos yet</div>'}`;
  bindThumbs(box);
  $('#cu-ph-add', box).onclick = () => openAddPhoto({ key, name, date: ymd(new Date()) }, () => drawCustPhotos(key, name, el));
  $$('[data-pi]', box).forEach((b) => b.onclick = () => openViewer(files, +b.dataset.pi, () => drawCustPhotos(key, name, el)));
}
// Photos on an appointment's details page
async function drawEventPhotos(ev, el) {
  const box = $('#d-photos', el); if (!box || !ev.work) return;
  const key = custKey(ev.work.customer), name = ev.work.customer;
  const addBtn = ev.writable !== false ? '<button class="row add-row" id="d-ph-add"><span class="pc" aria-hidden="true">+</span>Add photo</button>' : '';
  const shell = (inner) => `<h2 class="group-label">PHOTOS</h2><div class="group">${inner}${addBtn}</div>`;
  const bindAdd = () => { const b = $('#d-ph-add', box); if (b) b.onclick = () => openAddPhoto({ key, name, evId: ev.id, date: ymd(ev.start) }, () => drawEventPhotos(ev, el)); };
  if (!hasPhotoScope() && grantedScopes() != null) {
    box.innerHTML = shell('');
    const b = $('#d-ph-add', box); if (b) b.onclick = () => { store.set('pendingOpen', { type: 'event', id: ev.id, cal: ev.calId, ts: Date.now() }); if (confirm('To add photos, S_Cal needs your OK to save them in your own Google Drive. Continue?')) startAuth(false, { consent: true }).catch(handleErr); };
    return;
  }
  box.innerHTML = shell('');
  bindAdd();
  let files = [];
  try { files = await eventPhotos(ev.id); } catch (e) { if (e instanceof AuthPending) return; if (e.scope) store.set('scopes', ''); return; }
  if (!sheets.includes(el) || !files.length) return;
  box.innerHTML = shell(`<div class="ph-grid in-group">${files.map((f, i) => thumbHtml(f, i, f.appProperties && f.appProperties.label)).join('')}</div>`);
  bindThumbs(box); bindAdd();
  $$('[data-pi]', box).forEach((b) => b.onclick = () => openViewer(files, +b.dataset.pi, () => drawEventPhotos(ev, el)));
}
// Take or choose a photo, label it, save it to Drive
function openAddPhoto(ctx, done) {
  const st = { files: [], label: 'Before', other: '', date: ctx.date || ymd(new Date()) };
  const el = pushSheet(`<div class="sheet-nav"><button class="nav-txt" data-close>Cancel</button><h1 class="sheet-title">Add Photo<br><span class="muted">${esc(ctx.name)}</span></h1><span></span></div>
    <div class="sheet-body">
      <div class="ph-pick">
        <label class="btn-fill ph-cam">📷 Take photo<input type="file" accept="image/*" capture="environment" id="ph-cam" class="vh"></label>
        <label class="btn ph-lib">🖼 Choose from photos<input type="file" accept="image/*" multiple id="ph-lib" class="vh"></label>
      </div>
      <div id="ph-prev"></div>
      <h2 class="group-label">LABEL</h2>
      <div class="group"><div class="seg" id="ph-label" role="group" aria-label="Label">${PHOTO_LABELS.map((l) => `<button data-l="${l}" class="${l === st.label ? 'on' : ''}" aria-pressed="${l === st.label}">${l}</button>`).join('')}</div>
        <input class="row-input" id="ph-other" placeholder="Label, e.g. Week 4" aria-label="Your own label" hidden></div>
      <h2 class="group-label">DATE</h2>
      <div class="group"><div class="row"><label for="ph-date">Photo date</label><span class="dt"><input type="date" id="ph-date" value="${esc(st.date)}"></span></div></div>
      <button class="btn-fill" id="ph-save" disabled>Save photo</button>
      <div class="foot-note">Saved in your own Google Drive, folder “S_Cal Photos”, tagged to ${esc(ctx.name)}.</div>
    </div>`);
  el.classList.add('modal');
  const prev = $('#ph-prev', el), save = $('#ph-save', el);
  const pick = (e) => {
    const fl = [...(e.target.files || [])].filter((f) => /^image\//.test(f.type) || /\.(heic|heif|jpe?g|png|webp)$/i.test(f.name));
    if (!fl.length) return;
    st.files = fl;
    prev.innerHTML = `<div class="ph-grid">${fl.map((f, i) => `<div class="ph-tile"><img id="ph-p${i}" alt="Chosen photo ${i + 1}"></div>`).join('')}</div>`;
    fl.forEach((f, i) => { const u = URL.createObjectURL(f); const im = $('#ph-p' + i, el); im.onload = () => setTimeout(() => URL.revokeObjectURL(u), 1000); im.src = u; });
    save.disabled = false; save.textContent = fl.length > 1 ? `Save ${fl.length} photos` : 'Save photo';
  };
  $('#ph-cam', el).onchange = pick; $('#ph-lib', el).onchange = pick;
  $('#ph-label', el).onclick = (e) => {
    const b = e.target.closest('[data-l]'); if (!b) return;
    st.label = b.dataset.l;
    $$('#ph-label button', el).forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-pressed', x === b); });
    $('#ph-other', el).hidden = st.label !== 'Other'; if (st.label === 'Other') $('#ph-other', el).focus();
  };
  $('#ph-other', el).oninput = (e) => { st.other = e.target.value; };
  $('#ph-date', el).onchange = (e) => { if (e.target.value) st.date = e.target.value; };
  save.onclick = async () => {
    if (!st.files.length) return;
    save.disabled = true;
    const label = st.label === 'Other' ? String(st.other).trim() : st.label;
    try {
      for (let i = 0; i < st.files.length; i++) {
        save.textContent = st.files.length > 1 ? `Saving ${i + 1} of ${st.files.length}…` : 'Saving…';
        const blob = await downscale(st.files[i]);
        const f = await uploadPhoto(blob, { ...ctx, date: st.date, label });
        if (f && f.id) photoBlobs.set(f.id, URL.createObjectURL(blob));
      }
      photoIdx = null;
      const i = sheets.indexOf(el); if (i === sheets.length - 1) popSheet();
      toast(st.files.length > 1 ? `${st.files.length} photos saved` : 'Photo saved');
      if (done) done();
    } catch (e) {
      save.disabled = false; save.textContent = 'Try again';
      if (e.scope) { store.set('scopes', ''); toast('S_Cal needs your OK to save photos. Tap “Allow photos” on the customer page.', 5000); return; }
      handleErr(e);
    }
  };
}
// Full-screen photo viewer: swipe or tap ◀ ▶, delete with Undo
function openViewer(files, idx, changed) {
  const v = document.createElement('div');
  v.className = 'pv'; v.setAttribute('role', 'dialog'); v.setAttribute('aria-label', 'Photo');
  document.body.appendChild(v); document.body.classList.add('noscroll');
  let i = idx, seq = 0;
  const close = () => { v.remove(); if (!sheets.length) document.body.classList.remove('noscroll'); };
  const draw = () => {
    if (!files.length) { close(); return; }
    i = Math.max(0, Math.min(files.length - 1, i));
    const f = files[i], ap = f.appProperties || {}, my = ++seq;
    v.innerHTML = `<div class="pv-top"><button class="pv-btn" id="pv-close">Close</button><span class="pv-count">${i + 1} of ${files.length}</span><button class="pv-btn red-bg" id="pv-del">Delete</button></div>
      <div class="pv-img" id="pv-img"><div class="spinner light" role="status" aria-label="Loading"></div></div>
      <div class="pv-cap"><b>${esc(ap.label || 'Photo')}</b><span>${esc(longDate(parseYmd(photoDate(f))))}</span></div>
      <div class="pv-nav"><button class="pv-btn" id="pv-prev" ${i === 0 ? 'disabled' : ''}>◀ Previous</button><button class="pv-btn" id="pv-next" ${i === files.length - 1 ? 'disabled' : ''}>Next ▶</button></div>`;
    photoUrl(f.id).then((u) => { if (my === seq) $('#pv-img', v).innerHTML = `<img src="${esc(u)}" alt="${esc((ap.label || 'Photo') + ', ' + longDate(parseYmd(photoDate(f))))}">`; })
      .catch(() => { if (my === seq) $('#pv-img', v).innerHTML = '<div class="empty light">Couldn’t load this photo</div>'; });
    $('#pv-close', v).onclick = close;
    $('#pv-prev', v).onclick = () => { i--; draw(); };
    $('#pv-next', v).onclick = () => { i++; draw(); };
    $('#pv-del', v).onclick = async () => {
      const gone = files[i];
      try {
        await api(`${DRIVE}/files/${encodeURIComponent(gone.id)}`, { method: 'PATCH', json: { trashed: true } });
        files.splice(i, 1); photoIdx = null; draw(); if (changed) changed();
        toast('Photo deleted', 6000, { label: 'Undo', fn: () => api(`${DRIVE}/files/${encodeURIComponent(gone.id)}`, { method: 'PATCH', json: { trashed: false } })
          .then(() => { photoIdx = null; toast('Photo restored'); if (changed) changed(); }).catch(handleErr) });
      } catch (e) { handleErr(e); }
    };
  };
  onSwipe(v, (dir) => { if (dir === 'left' && i < files.length - 1) { i++; draw(); } else if (dir === 'right' && i > 0) { i--; draw(); } });
  draw();
  setTimeout(() => { const c = $('#pv-close', v); if (c) c.focus(); }, 50);
}

/* ---------- Opening a particular event (from a notification, or after a sign-in) ---------- */
// ?event=<id>&cal=<calendarId> is remembered first, so it survives a sign-in redirect
function captureDeepLink() {
  const q = new URLSearchParams(location.search);
  if (!q.has('event')) return;
  const id = q.get('event'), cal = q.get('cal');
  q.delete('event'); q.delete('cal');
  history.replaceState(null, '', redirectUri() + (q.toString() ? '?' + q : '') + location.hash);
  if (id && cal) store.set('pendingOpen', { type: 'event', id, cal, ts: Date.now() });
}
async function openEventById(cal, id) {
  try {
    const ev = normEvent(await api(evUrlOf(cal, id)), cal);
    if (ev.raw.status === 'cancelled') { toast('That event was deleted.'); return; }
    if (editor) return;   // don't interrupt unsaved changes
    closeAllSheets();
    selDate = midnight(ev.start); viewMonth = new Date(selDate.getFullYear(), selDate.getMonth(), 1);
    if (tab !== 'calendar') switchTab('calendar'); else { if (calView === 'year') calView = 'month'; render(); }
    openDetails(ev);
  } catch (e) { if (e.status === 404 || e.status === 410) toast('That event was deleted.'); else handleErr(e); }
}
async function openPending() {
  const p = store.get('pendingOpen'); if (!p) return;
  store.del('pendingOpen');
  if (Date.now() - (p.ts || 0) > 3600e3) return;
  if (p.type === 'event') await openEventById(p.cal, p.id);
  if (p.type === 'customer' && !editor) { closeAllSheets(); switchTab('customers'); await openCustomer(p.key); }
  if (p.type === 'settings' && !editor) { closeAllSheets(); switchTab('settings'); }
  if (hasPhotoScope() && p.type !== 'event') toast('Photos are on ✓');
}
if (navigator.serviceWorker) navigator.serviceWorker.addEventListener('message', (m) => {
  if (!m.data || m.data.type !== 'open-url') return;
  const u = new URL(m.data.url, location.href);
  if (u.searchParams.get('event') && u.searchParams.get('cal')) openEventById(u.searchParams.get('cal'), u.searchParams.get('event'));
});

/* ---------- Reminders on this iPhone (Web Push via the Worker) ---------- */
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
function pushSupport() {
  if (!API) return { ok: false, why: 'Coming soon: S_Cal will be able to send reminders to this iPhone.', soon: true };
  if (isIOS() && !isStandalone()) return { ok: false, why: 'To get reminders, open S_Cal from its icon on the Home Screen. (In Safari: Share → Add to Home Screen.)' };
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window))
    return { ok: false, why: isIOS() ? 'Reminders need iOS 16.4 or newer. Update the iPhone in Settings → General → Software Update.' : 'This browser can’t show notifications.' };
  if (Notification.permission === 'denied') return { ok: false, why: 'Notifications are turned off for S_Cal. Turn them on in iPhone Settings → Notifications → S_Cal.' };
  return { ok: true };
}
const urlB64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), (c) => c.charCodeAt(0));
const pushOn = () => !!store.get('pushOn') && typeof Notification !== 'undefined' && Notification.permission === 'granted';
function pushCalIds() {
  const all = cals.map((c) => c.id);
  const chosen = Array.isArray(S.pushCals) ? S.pushCals.filter((id) => all.includes(id)) : visibleCalIds();
  return [...new Set([workCalId(), ...chosen])];
}
function pushPrefs() {
  const prim = (cals.find((c) => c.primary) || {}).id;
  return {
    reminders: true,
    // the Worker always includes 'primary'
    calendars: pushCalIds().filter((c) => c !== 'primary' && c !== prim),
    dailySummary: /^\d\d:\d\d$/.test(S.dailySummary || '') ? S.dailySummary : null
  };
}
async function enablePush() {               // must run straight from her tap
  const sup = pushSupport(); if (!sup.ok) { toast(sup.why, 6000); return false; }
  const perm = await Notification.requestPermission();      // first await in the tap handler (iOS rule)
  if (perm !== 'granted') { toast('Notifications were not allowed. You can allow them in iPhone Settings → Notifications → S_Cal.', 6000); return false; }
  try { await subscribePush(); store.set('pushOn', true); toast('Reminders are on ✓'); return true; }
  catch (e) { handleErr(e); return false; }
}
async function subscribePush(retry) {
  const kr = await fetch(API + '/push/key');
  if (!kr.ok) throw new Error('Could not reach the S_Cal server');
  const { key } = await kr.json();
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (sub) {
    const cur = sub.options && sub.options.applicationServerKey && b64url(sub.options.applicationServerKey);
    if (cur && cur !== key) { await sub.unsubscribe(); sub = null; }
  }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64(key) });
  try {
    await worker('/push/subscribe', { sid: store.get('sid'), subscription: sub.toJSON(), tz: TZ, prefs: pushPrefs(), vapidKey: key });
  } catch (e) {
    if (e.code === 'stale_key' && !retry) { await sub.unsubscribe(); return subscribePush(true); }
    if (e.status === 401) { store.del('sid'); showLogin('Please sign in again.'); throw new AuthPending(); }
    throw e;
  }
}
async function disablePush() {
  try { const s = await (await navigator.serviceWorker.ready).pushManager.getSubscription(); if (s) await s.unsubscribe(); } catch { /* ignore */ }
  try { await worker('/push/unsubscribe', { sid: store.get('sid') }); } catch { /* ignore */ }
  store.del('pushOn');
  toast('Reminders are off on this iPhone');
}
function testPush() {
  return worker('/push/test', { sid: store.get('sid') }).then(() => toast('Test sent. It should arrive in a few seconds.', 4000))
    .catch((e) => { if (e.code === 'no_subscription') { store.del('pushOn'); toast('Reminders are off. Turn them on first.', 4000); if (tab === 'settings') renderSettings(); } else handleErr(e); });
}
// Calendars shown / client calendar / morning summary changed
function syncPushPrefs() { if (API && pushOn()) worker('/push/prefs', { sid: store.get('sid'), tz: TZ, prefs: pushPrefs() }).catch(() => {}); }
// iOS sometimes drops subscriptions: renew quietly when permission is already given (no tap needed)
function resubscribePush() { if (API && store.get('sid') && pushOn() && pushSupport().ok) subscribePush().catch(() => {}); }

/* ---------- Boot ---------- */
async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((r) => r.update()).catch(() => {});
  captureDeepLink();
  const hashRet = handleAuthReturn();
  const ret = codeFlow() ? await handleCodeReturn() : hashRet;
  if (ret && ret.pending) return;
  if (!configured()) return showLogin();
  if (ret && ret.error) {
    const quiet = ['interaction_required', 'login_required', 'consent_required', 'account_selection_required'].includes(ret.error);
    return showLogin(quiet ? '' : ret.error === 'access_denied' ? 'Sign-in was cancelled.' : ret.error === 'offline'
      ? 'Can’t reach the internet. Check your connection and try again.' : 'Sign-in failed (' + ret.error + '). Please try again.');
  }
  if (codeFlow()) {
    // People signed in with the old hourly tokens have an e-mail but no session yet: one more sign-in
    if (!store.get('sid')) return showLogin(store.get('email') ? MIGRATE_MSG : '');
  } else if (!tokenValid()) { if (store.get('email')) return reauth(); return showLogin(); }
  applyDisplay();
  showApp();
  switchTab('calendar');   // draws straight away from what's saved on the phone, then refreshes
  try {
    const before = visKey() + '#' + workCalId() + '#' + S.reminder;
    await Promise.all([
      store.get('email') ? null : api('https://www.googleapis.com/oauth2/v3/userinfo').then((u) => store.set('email', u.email)),
      loadCalendars(), loadSettings()]);
    applyCalDefaults();
    // Text size / contrast follow her Google account to a new phone
    if (S.display && JSON.stringify(S.display) !== JSON.stringify(store.get('display', null))) {
      store.set('display', S.display); applyDisplay(); if (!editor && !sheets.length) render();
    }
    setTimeout(flushErrors, 3000);
    // Only fetch events again if the settings changed what should be shown
    if (visKey() + '#' + workCalId() + '#' + S.reminder !== before) { invalidateCache(); if (!editor) render(); }
    if (tab === 'customers' && !sheets.length) render();
    await restoreDraft();
    resubscribePush();
    checkScopes();
    await openPending();
  } catch (e) { handleErr(e); }
}
// Older sign-ins didn't record which permissions she gave: ask Google once
async function checkScopes() {
  if (grantedScopes() != null) return;
  try {
    const tok = await getToken();
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(tok));
    if (r.ok) { const j = await r.json(); store.set('scopes', String(j.scope || '')); }
  } catch { /* try again next time */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { flushErrors(); return; }
  if (document.visibilityState !== 'visible' || $('#shell').hidden) return;
  if (!tokenValid(5 * 60000)) {
    if (codeFlow()) refreshToken().catch(() => {});   // quietly, no redirect
    else { if (!editor) reauth(); return; }
  }
  $('#today-num').textContent = new Date().getDate();
  if (!editor && tab === 'calendar') { invalidateCache(); render(); }
});
applyDisplay();
boot();
