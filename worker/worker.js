/* S_Cal API — Cloudflare Worker (single ES module, no build step).
 *
 *  Auth (Google authorization-code flow; the client secret and refresh tokens stay here):
 *    POST /auth/exchange   {code, redirect_uri, code_verifier?} -> {access_token, expires_in, sid, email, scope}
 *    POST /auth/refresh    {sid}                                -> {access_token, expires_in, email, scope} | 401 {error:'reauth'}
 *    POST /auth/logout     {sid}                                -> {ok:true}
 *  Push (Web Push, VAPID + RFC 8291 aes128gcm):
 *    GET  /push/key                                             -> {key}   (VAPID public key, base64url, uncompressed P-256)
 *    POST /push/subscribe  {sid, subscription, tz, prefs, vapidKey?} -> {ok:true}
 *    POST /push/prefs      {sid, tz?, prefs}                    -> {ok:true}
 *    POST /push/status     {sid}                                -> {subscribed, tz, prefs}
 *    POST /push/unsubscribe{sid}                                -> {ok:true}
 *    POST /push/test       {sid}                                -> {ok:true} | 404 {error:'no_subscription'}
 *  Cron (every 5 minutes): event reminders + optional daily summary.
 *
 *  Bindings: KV namespace SCAL_KV; var GOOGLE_CLIENT_ID; secret GOOGLE_CLIENT_SECRET.
 *  Optional vars: ALLOW_LOCAL="1" (allow http://127.0.0.1:* / http://localhost:* origins and redirect URIs),
 *    APP_URL (default https://cynicalb0t.github.io/s-cal/), VAPID_SUBJECT (default APP_URL),
 *    GOOGLE_TOKEN_URL, GOOGLE_REVOKE_URL, GOOGLE_API_BASE (for testing with mocks).
 */

const DEFAULT_APP_URL = 'https://cynicalb0t.github.io/s-cal/';
const PROD_ORIGIN = 'https://cynicalb0t.github.io';
const LOCAL_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?$/;
const PUSH_HOST_RE = /^(web\.push\.apple\.com|fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|push\.services\.mozilla\.com|[a-z0-9-]+\.notify\.windows\.com|[a-z0-9.-]+\.push\.apple\.com)$/;
const SESSION_TTL = 60 * 60 * 24 * 400;      // sessions expire after ~13 months without use
const DEDUPE_TTL = 60 * 60 * 48;             // reminder "already sent" markers
const LOOKAHEAD_MS = 26 * 3600e3;
const GRACE_MS = 15 * 60e3;                  // send a reminder up to 15 min late (missed cron runs), never later
const SUMMARY_WINDOW_MIN = 30;
const MAX_BODY = 8192;

const enc = new TextEncoder();
const dec = new TextDecoder();

/* ---------------- small helpers ---------------- */
const b64u = {
  enc(buf) {
    const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  dec(str) {
    const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
    const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
};
const concat = (...arrs) => {
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
};
async function sha256hex(s) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));
  return [...h].map((x) => x.toString(16).padStart(2, '0')).join('');
}
const randomId = (bytes = 32) => b64u.enc(crypto.getRandomValues(new Uint8Array(bytes)));
const SID_RE = /^[A-Za-z0-9_-]{43}$/;
const sessKey = async (sid) => 's:' + (await sha256hex('sid:' + sid));   // KV never holds the raw session id
const cfg = (env) => ({
  appUrl: env.APP_URL || DEFAULT_APP_URL,
  tokenUrl: env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
  revokeUrl: env.GOOGLE_REVOKE_URL || 'https://oauth2.googleapis.com/revoke',
  api: (env.GOOGLE_API_BASE || 'https://www.googleapis.com').replace(/\/$/, ''),
  local: env.ALLOW_LOCAL === '1' || env.ALLOW_LOCAL === 'true'
});

class HttpError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }

/* ---------------- CORS ---------------- */
function allowedOrigin(origin, env) {
  if (!origin) return null;
  if (origin === PROD_ORIGIN) return origin;
  if (cfg(env).local && LOCAL_ORIGIN_RE.test(origin)) return origin;
  return null;
}
function corsHeaders(origin) {
  const h = { Vary: 'Origin' };
  if (origin) Object.assign(h, {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400'
  });
  return h;
}
function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(origin) }
  });
}

/* ---------------- light rate limiting (per isolate, best effort; KV writes are too scarce for this) ---------------- */
const RL = new Map();
function rateLimited(key, limit, windowMs = 60e3) {
  const now = Date.now();
  let r = RL.get(key);
  if (!r || now - r.t > windowMs) { r = { t: now, n: 0 }; RL.set(key, r); }
  r.n++;
  if (RL.size > 5000) for (const [k, v] of RL) if (now - v.t > windowMs) RL.delete(k);
  return r.n > limit;
}

/* ---------------- KV records ----------------
 *  s:<sha256(sid)>  -> {rt, email, scope, created, used, sub?, tz?, prefs?}
 *  e:<email>        -> [sessionKey, ...]        (sessions sharing one Google grant)
 *  subs             -> [sessionKey, ...]        (sessions with a push subscription; read by cron)
 *  vapid            -> {pub, jwk}
 *  r:<hash>, ds:<hash> -> "1" with TTL           (reminder / daily summary already sent)
 */
const kvGet = (env, k) => env.SCAL_KV.get(k, 'json');
const kvPut = (env, k, v, ttl) => env.SCAL_KV.put(k, JSON.stringify(v), ttl ? { expirationTtl: ttl } : undefined);
async function listAdd(env, k, item) {
  const l = (await kvGet(env, k)) || [];
  if (!l.includes(item)) { l.push(item); await kvPut(env, k, l); }
}
async function listRemove(env, k, item) {
  const l = (await kvGet(env, k)) || [];
  const n = l.filter((x) => x !== item);
  if (n.length !== l.length) { if (n.length) await kvPut(env, k, n); else await env.SCAL_KV.delete(k); }
  return n;
}
async function deleteSession(env, key, sess) {
  await env.SCAL_KV.delete(key);
  await listRemove(env, 'subs', key);
  if (sess && sess.email) return listRemove(env, 'e:' + sess.email, key);
  return [];
}

/* ---------------- Google OAuth ---------------- */
async function googleToken(env, params) {
  const body = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, ...params });
  const res = await fetch(cfg(env).tokenUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body
  });
  let j = {}; try { j = await res.json(); } catch { /* ignore */ }
  return { ok: res.ok, status: res.status, j };
}
function emailFromIdToken(idt) {
  // Received directly from Google's token endpoint over TLS, so no signature check is needed (OIDC Core 3.1.3.7).
  try { const p = JSON.parse(dec.decode(b64u.dec(idt.split('.')[1]))); return p.email_verified === false ? null : p.email; } catch { return null; }
}
const ATC = new Map(); // access-token cache per isolate: sessionKey -> {t, exp}

async function accessTokenFor(env, key, sess) {
  const c = ATC.get(key);
  if (c && c.exp - 120e3 > Date.now()) return c.t;
  const r = await googleToken(env, { grant_type: 'refresh_token', refresh_token: sess.rt });
  if (!r.ok) {
    if (r.j.error === 'invalid_grant' || r.j.error === 'unauthorized_client') {
      await deleteSession(env, key, sess);
      throw new HttpError(401, 'reauth');
    }
    console.log('refresh failed', r.status, r.j.error || '');
    throw new HttpError(502, 'google_unavailable');
  }
  const t = { t: r.j.access_token, exp: Date.now() + (Number(r.j.expires_in) || 3600) * 1000, scope: r.j.scope };
  ATC.set(key, t);
  return t.t;
}

function allowedRedirect(uri, env) {
  if (typeof uri !== 'string' || uri.length > 300) return false;
  const app = cfg(env).appUrl;
  if (uri === app || uri === app + 'index.html') return true;
  if (cfg(env).local) { try { const u = new URL(uri); return LOCAL_ORIGIN_RE.test(u.origin); } catch { return false; } }
  return false;
}

async function authExchange(env, body) {
  const { code, redirect_uri, code_verifier } = body;
  if (typeof code !== 'string' || code.length < 10 || code.length > 2048) throw new HttpError(400, 'bad_code');
  if (!allowedRedirect(redirect_uri, env)) throw new HttpError(400, 'bad_redirect_uri');
  if (code_verifier !== undefined && (typeof code_verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(code_verifier))) throw new HttpError(400, 'bad_code_verifier');
  const params = { grant_type: 'authorization_code', code, redirect_uri };
  if (code_verifier) params.code_verifier = code_verifier;
  const r = await googleToken(env, params);
  if (!r.ok) {
    console.log('exchange failed', r.status, r.j.error || '');
    throw new HttpError(r.status >= 500 ? 502 : 400, r.j.error === 'invalid_grant' ? 'invalid_code' : 'exchange_failed');
  }
  let email = r.j.id_token ? emailFromIdToken(r.j.id_token) : null;
  if (!email) {
    const u = await fetch(cfg(env).api + '/oauth2/v3/userinfo', { headers: { Authorization: 'Bearer ' + r.j.access_token } });
    if (u.ok) email = (await u.json()).email;
  }
  if (!email || typeof email !== 'string') throw new HttpError(400, 'no_email');
  email = email.toLowerCase();

  let rt = r.j.refresh_token;
  if (!rt) {
    // Already granted earlier, Google sent no new refresh token: reuse the one we hold for this account.
    for (const k of (await kvGet(env, 'e:' + email)) || []) {
      const s = await kvGet(env, k);
      if (s && s.rt) { rt = s.rt; break; }
    }
    if (!rt) throw new HttpError(409, 'consent_required'); // client: start again with prompt=consent
  }
  const sid = randomId(32);
  const key = await sessKey(sid);
  const now = Date.now();
  await kvPut(env, key, { rt, email, scope: r.j.scope || '', created: now, used: now }, SESSION_TTL);
  await listAdd(env, 'e:' + email, key);
  ATC.set(key, { t: r.j.access_token, exp: now + (Number(r.j.expires_in) || 3600) * 1000 });
  return { access_token: r.j.access_token, expires_in: Number(r.j.expires_in) || 3600, sid, email, scope: r.j.scope || '' };
}

async function loadSession(env, sid) {
  if (typeof sid !== 'string' || !SID_RE.test(sid)) throw new HttpError(401, 'reauth');
  const key = await sessKey(sid);
  const sess = await kvGet(env, key);
  if (!sess) throw new HttpError(401, 'reauth');
  return { key, sess };
}

async function authRefresh(env, body) {
  const { key, sess } = await loadSession(env, body.sid);
  const r = await googleToken(env, { grant_type: 'refresh_token', refresh_token: sess.rt });
  if (!r.ok) {
    if (r.j.error === 'invalid_grant' || r.j.error === 'unauthorized_client') {
      await deleteSession(env, key, sess);
      throw new HttpError(401, 'reauth');
    }
    console.log('refresh failed', r.status, r.j.error || '');
    throw new HttpError(502, 'google_unavailable');
  }
  const now = Date.now();
  ATC.set(key, { t: r.j.access_token, exp: now + (Number(r.j.expires_in) || 3600) * 1000 });
  // Touch the session (keeps its TTL rolling) at most once a day to save KV writes.
  if (r.j.scope) sess.scope = r.j.scope;
  if (now - (sess.used || 0) > 86400e3) { sess.used = now; await kvPut(env, key, sess, SESSION_TTL); }
  return { access_token: r.j.access_token, expires_in: Number(r.j.expires_in) || 3600, email: sess.email, scope: sess.scope || '' };
}

async function authLogout(env, body) {
  let s;
  try { s = await loadSession(env, body.sid); } catch { return { ok: true }; }
  const remaining = await deleteSession(env, s.key, s.sess);
  ATC.delete(s.key);
  // Revoking kills the whole Google grant, so only do it when no other device is signed in with it.
  if (!remaining.length) {
    try { await fetch(cfg(env).revokeUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: s.sess.rt }) }); }
    catch { /* best effort */ }
  }
  return { ok: true };
}

/* ---------------- VAPID ---------------- */
let VAPID = null; // cached {pub, priv: CryptoKey}
async function vapidKeys(env) {
  if (VAPID) return VAPID;
  let v = await kvGet(env, 'vapid');
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pub = b64u.enc(await crypto.subtle.exportKey('raw', kp.publicKey));
    const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    v = { pub, jwk, created: Date.now() };
    await kvPut(env, 'vapid', v);
    // If two requests raced, keep whichever landed in KV so every caller agrees.
    const again = await kvGet(env, 'vapid');
    if (again && again.pub) v = again;
  }
  const priv = await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  VAPID = { pub: v.pub, priv };
  return VAPID;
}
async function vapidAuth(env, endpoint) {
  const { pub, priv } = await vapidKeys(env);
  const aud = new URL(endpoint).origin;
  const header = b64u.enc(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u.enc(enc.encode(JSON.stringify({
    aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT || cfg(env).appUrl
  })));
  const unsigned = header + '.' + claims;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, enc.encode(unsigned)); // raw r||s (JWS format)
  return `vapid t=${unsigned}.${b64u.enc(sig)}, k=${pub}`;
}

/* ---------------- RFC 8291 payload encryption (aes128gcm) ---------------- */
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
async function encryptPayload(sub, plaintext, opts = {}) {
  const uaPub = b64u.dec(sub.keys.p256dh);
  const auth = b64u.dec(sub.keys.auth);
  const as = opts.asKeyPair || await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(auth, ecdh, concat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = opts.salt || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const data = concat(typeof plaintext === 'string' ? enc.encode(plaintext) : plaintext, new Uint8Array([2])); // 0x02 = last record
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, data));
  const rs = 4096;
  const header = concat(salt, new Uint8Array([(rs >>> 24) & 255, (rs >>> 16) & 255, (rs >>> 8) & 255, rs & 255, asPub.length]), asPub);
  return concat(header, ct);
}

function validSubscription(s) {
  if (!s || typeof s !== 'object' || typeof s.endpoint !== 'string' || s.endpoint.length > 1024 || !s.keys) return false;
  let u; try { u = new URL(s.endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || !PUSH_HOST_RE.test(u.hostname)) return false;
  try {
    const p = b64u.dec(s.keys.p256dh), a = b64u.dec(s.keys.auth);
    return p.length === 65 && p[0] === 4 && a.length === 16;
  } catch { return false; }
}

/** Sends one push. Returns 'ok' | 'gone' | 'error'. */
async function sendPush(env, sub, payload, ttl = 3600) {
  const body = await encryptPayload(sub, JSON.stringify(payload));
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidAuth(env, sub.endpoint),
      'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
      TTL: String(ttl), Urgency: 'high'
    },
    body
  });
  if (res.status === 404 || res.status === 410) return 'gone';
  if (!res.ok) { console.log('push failed', res.status); return 'error'; }
  return 'ok';
}

/* ---------------- push endpoints ---------------- */
function validTz(tz) {
  if (typeof tz !== 'string' || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return true; } catch { return false; }
}
function cleanPrefs(p) {
  p = p && typeof p === 'object' ? p : {};
  const out = { reminders: p.reminders !== false, calendars: [], dailySummary: null };
  if (Array.isArray(p.calendars)) {
    out.calendars = [...new Set(p.calendars.filter((c) => typeof c === 'string' && c.length > 0 && c.length <= 256))].slice(0, 20);
  }
  if (typeof p.dailySummary === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(p.dailySummary)) out.dailySummary = p.dailySummary;
  return out;
}
async function pushSubscribe(env, body) {
  const { key, sess } = await loadSession(env, body.sid);
  if (!validSubscription(body.subscription)) throw new HttpError(400, 'bad_subscription');
  if (body.vapidKey !== undefined && body.vapidKey !== (await vapidKeys(env)).pub) throw new HttpError(409, 'stale_key');
  const tz = body.tz === undefined ? (sess.tz || 'Asia/Singapore') : body.tz;
  if (!validTz(tz)) throw new HttpError(400, 'bad_tz');
  const { endpoint, keys } = body.subscription;
  sess.sub = { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
  sess.tz = tz;
  sess.prefs = cleanPrefs(body.prefs);
  await kvPut(env, key, sess, SESSION_TTL);
  await listAdd(env, 'subs', key);
  return { ok: true };
}
async function pushPrefs(env, body) {
  const { key, sess } = await loadSession(env, body.sid);
  if (body.tz !== undefined) { if (!validTz(body.tz)) throw new HttpError(400, 'bad_tz'); sess.tz = body.tz; }
  sess.prefs = cleanPrefs(body.prefs);
  await kvPut(env, key, sess, SESSION_TTL);
  return { ok: true };
}
async function pushStatus(env, body) {
  const { sess } = await loadSession(env, body.sid);
  return { subscribed: !!sess.sub, endpointHost: sess.sub ? new URL(sess.sub.endpoint).hostname : null, tz: sess.tz || null, prefs: sess.prefs || cleanPrefs({}) };
}
async function pushUnsubscribe(env, body) {
  const { key, sess } = await loadSession(env, body.sid);
  delete sess.sub;
  await kvPut(env, key, sess, SESSION_TTL);
  await listRemove(env, 'subs', key);
  return { ok: true };
}
async function pushTest(env, body) {
  const { key, sess } = await loadSession(env, body.sid);
  if (!sess.sub) throw new HttpError(404, 'no_subscription');
  const r = await sendPush(env, sess.sub, { title: 'S_Cal', body: 'Notifications are working ✓', url: cfg(env).appUrl, tag: 'scal-test' }, 600);
  if (r === 'gone') { delete sess.sub; await kvPut(env, key, sess, SESSION_TTL); await listRemove(env, 'subs', key); throw new HttpError(410, 'subscription_gone'); }
  if (r !== 'ok') throw new HttpError(502, 'push_failed');
  return { ok: true };
}

/* ---------------- time zone helpers ---------------- */
function zoneParts(ms, tz) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = {}; for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, s: +p.second };
}
function tzOffsetMs(ms, tz) {
  const p = zoneParts(ms, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}
function zonedToUtc(y, m, d, h, mi, tz) {
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let t = guess - tzOffsetMs(guess, tz);
  t = guess - tzOffsetMs(t, tz); // second pass handles DST edges
  return t;
}
const pad2 = (n) => String(n).padStart(2, '0');
const hhmm = (ms, tz) => { const p = zoneParts(ms, tz); return pad2(p.h) + ':' + pad2(p.mi); };
function relLabel(min) {
  if (min <= 0) return 'starting now';
  if (min % 1440 === 0) return min === 1440 ? 'tomorrow' : `in ${min / 1440} days`;
  if (min < 60) return `in ${min} min`;
  const h = Math.floor(min / 60), m = min % 60;
  return `in ${h} hour${h > 1 ? 's' : ''}${m ? ` ${m} min` : ''}`;
}

/* ---------------- calendar helpers ---------------- */
function decodeWork(e) {
  const p = e.extendedProperties && e.extendedProperties.private;
  if (!p || p.gbWork !== '1') return null;
  let s = '';
  for (let i = 0; p['gbD' + i] !== undefined; i++) s += p['gbD' + i];
  try {
    const w = JSON.parse(s);
    return { customer: String(w.customer || ''), services: Array.isArray(w.services) ? w.services : [] };
  } catch { return { customer: '', services: [] }; }
}

async function listEvents(env, token, calId, timeMin, timeMax) {
  const out = []; let pageToken = '';
  const fields = 'timeZone,defaultReminders,nextPageToken,items(id,status,summary,start,end,reminders,extendedProperties,attendees(self,responseStatus))';
  for (let page = 0; page < 5; page++) {
    const q = new URLSearchParams({
      singleEvents: 'true', orderBy: 'startTime', maxResults: '250',
      timeMin: new Date(timeMin).toISOString(), timeMax: new Date(timeMax).toISOString(), fields
    });
    if (pageToken) q.set('pageToken', pageToken);
    const res = await fetch(`${cfg(env).api}/calendar/v3/calendars/${encodeURIComponent(calId)}/events?${q}`, { headers: { Authorization: 'Bearer ' + token } });
    if (res.status === 401) { const e = new HttpError(401, 'token'); throw e; }
    if (!res.ok) { console.log('events list failed', res.status); return null; } // e.g. calendar removed: skip it
    const j = await res.json();
    out.push({ calId, tz: j.timeZone, defaults: j.defaultReminders || [], items: j.items || [] });
    if (!j.nextPageToken) break;
    pageToken = j.nextPageToken;
  }
  return out;
}
/** Flattens pages into [{e, calId, start(ms), allDay, minutesList}] with duplicates removed. */
async function gatherEvents(env, token, sess, timeMin, timeMax) {
  const cals = ['primary', ...((sess.prefs && sess.prefs.calendars) || []).filter((c) => c !== 'primary')];
  const tzUser = sess.tz || 'Asia/Singapore';
  const seen = new Set(), out = [];
  const pages = await Promise.all(cals.map((c) => listEvents(env, token, c, timeMin, timeMax)));
  for (const list of pages) {
    if (!list) continue;
    for (const pg of list) {
      for (const e of pg.items) {
        if (!e || e.status === 'cancelled' || !e.start) continue;
        if (Array.isArray(e.attendees) && e.attendees.some((a) => a.self && a.responseStatus === 'declined')) continue;
        if (seen.has(e.id)) continue; seen.add(e.id);
        const allDay = !!e.start.date;
        let start;
        if (allDay) { const [y, m, d] = e.start.date.split('-').map(Number); start = zonedToUtc(y, m, d, 0, 0, pg.tz || tzUser); }
        else start = Date.parse(e.start.dateTime);
        if (!isFinite(start)) continue;
        const rem = e.reminders || { useDefault: true };
        const src = rem.useDefault ? pg.defaults : (rem.overrides || []);
        const minutesList = [...new Set(src.filter((r) => r && (r.method === 'popup' || !r.method) && Number.isFinite(r.minutes)).map((r) => r.minutes))];
        out.push({ e, calId: pg.calId, start, allDay, minutesList });
      }
    }
  }
  return out;
}

function reminderPayload(env, ev, min, tz) {
  const time = ev.allDay ? 'All day' : hhmm(ev.start, tz);
  const w = decodeWork(ev.e);
  const url = `${cfg(env).appUrl}?event=${encodeURIComponent(ev.e.id)}&cal=${encodeURIComponent(ev.calId)}`;
  const rel = relLabel(min);
  if (w) {
    const name = (w.customer || '').trim() || 'Appointment';
    const services = w.services.map((s) => s && s.name).filter(Boolean).join(', ') || (ev.e.summary || 'Appointment');
    return { title: `${name} · ${time}`, body: `${services} · ${rel}`, url, tag: 'scal-' + ev.e.id };
  }
  return { title: `${ev.e.summary || '(No title)'} · ${time}`, body: rel.charAt(0).toUpperCase() + rel.slice(1), url, tag: 'scal-' + ev.e.id };
}

/* ---------------- cron ---------------- */
async function runCron(env, nowMs) {
  const keys = (await kvGet(env, 'subs')) || [];
  const stats = { sessions: keys.length, sent: 0, gone: 0, errors: 0 };
  for (const key of keys) {
    try { await cronSession(env, key, nowMs, stats); }
    catch (e) { stats.errors++; ATC.delete(key); console.log('cron session error', e && (e.code || e.name)); }
  }
  return stats;
}
async function cronSession(env, key, now, stats) {
  const sess = await kvGet(env, key);
  if (!sess) { await listRemove(env, 'subs', key); return; }
  if (!sess.sub) { await listRemove(env, 'subs', key); return; }
  const prefs = sess.prefs || cleanPrefs({});
  const tz = sess.tz || 'Asia/Singapore';

  // What is due now?
  const due = []; // [{dedupeKey, payload, ttl}]
  let token;
  try { token = await accessTokenFor(env, key, sess); }
  catch (e) { if (e.code === 'reauth') return; throw e; }
  const getToken = () => token;

  if (prefs.reminders) {
    const evs = await gatherEvents(env, getToken(), sess, now - GRACE_MS, now + LOOKAHEAD_MS);
    for (const ev of evs) {
      for (const min of ev.minutesList) {
        const fireAt = ev.start - min * 60e3;
        if (now < fireAt || now >= fireAt + GRACE_MS) continue;
        const dk = 'r:' + (await sha256hex(`${key}|${ev.calId}|${ev.e.id}|${ev.start}|${min}`)).slice(0, 40);
        due.push({ dk, payload: reminderPayload(env, ev, min, tz), ttl: Math.max(60, Math.round((ev.start + 3600e3 - now) / 1000)) });
      }
    }
  }

  if (prefs.dailySummary) {
    const p = zoneParts(now, tz);
    const [th, tm] = prefs.dailySummary.split(':').map(Number);
    const diff = (p.h * 60 + p.mi) - (th * 60 + tm);
    if (diff >= 0 && diff < SUMMARY_WINDOW_MIN) {
      const date = `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
      const dk = 'ds:' + (await sha256hex(`${key}|${date}`)).slice(0, 40);
      if (!(await env.SCAL_KV.get(dk))) {
        const dayStart = zonedToUtc(p.y, p.m, p.d, 0, 0, tz);
        const nd = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
        const dayEnd = zonedToUtc(nd.getUTCFullYear(), nd.getUTCMonth() + 1, nd.getUTCDate(), 0, 0, tz);
        const evs = (await gatherEvents(env, getToken(), sess, dayStart, dayEnd))
          .filter((x) => x.start >= dayStart && x.start < dayEnd || x.allDay && x.e.start.date === date)
          .sort((a, b) => a.start - b.start);
        due.push({ dk, payload: summaryPayload(env, evs, tz), ttl: 6 * 3600, mark: true });
      }
    }
  }

  for (const d of due) {
    if (!d.mark && await env.SCAL_KV.get(d.dk)) continue;
    const r = await sendPush(env, sess.sub, d.payload, d.ttl);
    if (r === 'gone') {
      stats.gone++;
      delete sess.sub; await kvPut(env, key, sess, SESSION_TTL); await listRemove(env, 'subs', key);
      return;
    }
    if (r === 'ok') { stats.sent++; await env.SCAL_KV.put(d.dk, '1', { expirationTtl: DEDUPE_TTL }); }
    else stats.errors++; // left unmarked: retried next run while still inside the grace window
  }
}
function summaryPayload(env, evs, tz) {
  const work = evs.filter((x) => decodeWork(x.e));
  const other = evs.length - work.length;
  const otherTxt = other ? `${other} other event${other > 1 ? 's' : ''}` : '';
  let title;
  if (work.length) {
    const first = work.find((x) => !x.allDay) || work[0];
    title = `Today: ${work.length} appointment${work.length > 1 ? 's' : ''}, first at ${first.allDay ? 'all day' : hhmm(first.start, tz)}`;
  } else title = 'Today: no appointments';
  const lines = work.slice(0, 6).map((x) => {
    const w = decodeWork(x.e);
    return `${x.allDay ? 'All day' : hhmm(x.start, tz)} ${(w.customer || '').trim() || x.e.summary || 'Appointment'}`;
  });
  if (work.length > 6) lines.push(`+${work.length - 6} more`);
  if (otherTxt) lines.push((work.length ? 'Plus ' : '') + otherTxt);
  return { title, body: lines.join('\n') || 'Nothing on the calendar.', url: cfg(env).appUrl, tag: 'scal-daily' };
}

/* ---------------- router ---------------- */
const ROUTES = {
  'POST /auth/exchange': [authExchange, 10],
  'POST /auth/refresh': [authRefresh, 30],
  'POST /auth/logout': [authLogout, 10],
  'POST /push/subscribe': [pushSubscribe, 10],
  'POST /push/prefs': [pushPrefs, 20],
  'POST /push/status': [pushStatus, 30],
  'POST /push/unsubscribe': [pushUnsubscribe, 10],
  'POST /push/test': [pushTest, 5]
};

async function handle(req, env) {
  const url = new URL(req.url);
  const origin = allowedOrigin(req.headers.get('Origin'), env);
  const ip = req.headers.get('CF-Connecting-IP') || 'local';

  if (req.method === 'OPTIONS') return new Response(null, { status: origin ? 204 : 403, headers: corsHeaders(origin) });
  if (rateLimited('ip:' + ip, 120)) return json({ error: 'rate_limited' }, 429, origin);

  if (req.method === 'GET' && url.pathname === '/health') return json({ ok: true }, 200, origin);
  if (req.method === 'GET' && url.pathname === '/push/key') return json({ key: (await vapidKeys(env)).pub }, 200, origin);

  const route = ROUTES[req.method + ' ' + url.pathname];
  if (!route) return json({ error: 'not_found' }, 404, origin);
  if (!origin) return json({ error: 'origin_not_allowed' }, 403, null);
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.SCAL_KV) return json({ error: 'server_not_configured' }, 500, origin);
  if (!(req.headers.get('Content-Type') || '').includes('application/json')) return json({ error: 'json_required' }, 415, origin);

  const raw = await req.text();
  if (raw.length > MAX_BODY) return json({ error: 'too_large' }, 413, origin);
  let body; try { body = JSON.parse(raw); } catch { return json({ error: 'bad_json' }, 400, origin); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'bad_json' }, 400, origin);

  const [fn, limit] = route;
  const rlKey = url.pathname + ':' + (typeof body.sid === 'string' ? body.sid.slice(0, 12) : ip);
  if (rateLimited(rlKey, limit)) return json({ error: 'rate_limited' }, 429, origin);
  try {
    return json(await fn(env, body), 200, origin);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.code }, e.status, origin);
    console.log('unhandled', e && e.name, e && e.message && e.message.slice(0, 100));
    return json({ error: 'server_error' }, 500, origin);
  }
}

export default {
  fetch: (req, env) => handle(req, env),
  scheduled(event, env, ctx) {
    ctx.waitUntil(runCron(env, event.scheduledTime || Date.now()).then((s) => console.log('cron', JSON.stringify(s))));
  }
};
