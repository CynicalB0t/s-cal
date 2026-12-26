# Frontend changes for the S_Cal API Worker

The Worker is in `worker/worker.js`; setup is in `SETUP.md`. Everything below goes in the frontend: `config.js`, `app.js` and `sw.js`.

Code snippets fit the current `app.js` helpers (`store`, `CFG`, `toast`, `showLogin`, `TZ`, `visibleCalIds`, `workCalId`, `openDetails`, `normEvent`, `CAL`).

---

## 0. Config

```js
// config.js
window.APP_CONFIG = {
  clientId: '925685992314-mqu3f1cg89re7dupu5e0t0ivem7ccgdu.apps.googleusercontent.com',
  apiBase: 'https://s-cal-api.<subdomain>.workers.dev'   // no trailing slash
};
```

```js
// app.js top
const SCOPES = ['openid', 'email',
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/drive.appdata',
  'https://www.googleapis.com/auth/drive.file'].join(' ');
const API = (CFG.apiBase || '').replace(/\/$/, '');
async function worker(path, body) {
  const res = await fetch(API + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  let j = {}; try { j = await res.json(); } catch { /* ignore */ }
  if (!res.ok) { const e = new Error(j.error || 'Error ' + res.status); e.status = res.status; e.code = j.error; throw e; }
  return j;
}
```

The Worker accepts requests only from origin `https://cynicalb0t.github.io`. It also accepts `http://127.0.0.1:*` and `http://localhost:*` if the `ALLOW_LOCAL=1` variable is set. Requests must send `Content-Type: application/json`.

**Worker error codes:**

| Code | Meaning | What the client does |
|---|---|---|
| `401 {error:'reauth'}` | Session unknown or Google access revoked | Clear `sid`, show sign-in |
| `409 consent_required` | Exchange got no refresh token | Restart sign-in with `prompt=consent` |
| `409 stale_key` | Push subscription used an old VAPID key | Resubscribe |
| `429 rate_limited` | Too many requests | Back off |
| `502 google_unavailable` | Temporary | Keep the user signed in, retry later |

---

## 1. Sign-in: authorization-code flow with PKCE

Replace `startAuth`, `handleAuthReturn`, `tokenValid`, `reauth` and `api` (lines ~67–118).

```js
const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, '');
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function startAuth(forceConsent) {
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));            // PKCE
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  store.set('state', state); store.set('pkce', verifier);                         // localStorage survives the redirect in iOS standalone
  const p = new URLSearchParams({
    client_id: CFG.clientId, redirect_uri: redirectUri(), response_type: 'code',
    scope: SCOPES, include_granted_scopes: 'true', access_type: 'offline', state,
    code_challenge: challenge, code_challenge_method: 'S256'
  });
  const hint = store.get('email');
  if (hint) p.set('login_hint', hint);
  // First sign-in on this device (no sid yet) must use prompt=consent, or Google may not issue a refresh token.
  if (forceConsent || !store.get('sid')) p.set('prompt', 'consent');
  else p.set('prompt', 'select_account');
  location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + p.toString();
}

// Google now returns ?code=…&state=… in the QUERY (not the #hash).
async function handleAuthReturn() {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return null;
  // Keep any deep-link params (?event=&cal=) but drop the OAuth ones
  ['code', 'state', 'scope', 'authuser', 'prompt', 'hd', 'error', 'iss'].forEach((k) => q.delete(k));
  const code = new URLSearchParams(location.search).get('code');
  const err = new URLSearchParams(location.search).get('error');
  const gotState = new URLSearchParams(location.search).get('state');
  history.replaceState(null, '', redirectUri() + (q.toString() ? '?' + q : ''));
  const expected = store.get('state'), verifier = store.get('pkce');
  store.del('state'); store.del('pkce');
  if (err) return { error: err };
  if (!expected || gotState !== expected) return { error: 'state_mismatch' };
  try {
    const r = await worker('/auth/exchange', { code, redirect_uri: redirectUri(), code_verifier: verifier });
    store.set('sid', r.sid);
    store.set('email', r.email);
    store.set('token', { t: r.access_token, exp: Date.now() + r.expires_in * 1000 });
    return { ok: true };
  } catch (e) {
    if (e.code === 'consent_required') { startAuth(true); return { pending: true }; }
    return { error: e.code || 'exchange_failed' };
  }
}

const tokenValid = (margin = 60000) => { const t = store.get('token'); return t && t.exp - margin > Date.now() ? t.t : null; };

// One refresh at a time, shared by all callers.
let refreshing = null;
function refreshToken() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const sid = store.get('sid');
    if (!sid) throw new AuthPending();
    try {
      const r = await worker('/auth/refresh', { sid });
      store.set('token', { t: r.access_token, exp: Date.now() + r.expires_in * 1000 });
      return r.access_token;
    } catch (e) {
      if (e.status === 401) { store.del('sid'); store.del('token'); saveDraftIfOpen(); showLogin('Please sign in again.'); throw new AuthPending(); }
      throw e;   // offline / 5xx: keep the session, the caller shows the usual error toast
    }
  })().finally(() => { refreshing = null; });
  return refreshing;
}
async function getToken(margin = 60000) { return tokenValid(margin) || refreshToken(); }

async function api(url, opts = {}, retried) {
  const tok = await getToken();
  const headers = { Authorization: 'Bearer ' + tok, ...(opts.headers || {}) };
  let body = opts.body;
  if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json); }
  const res = await fetch(url, { method: opts.method || 'GET', headers, body });
  if (res.status === 401 && !retried) { store.del('token'); return api(url, opts, true); }   // token revoked early: refresh once
  if (res.status === 401) { store.del('token'); throw new AuthPending(); }
  /* …rest unchanged (error handling, 204, json/text)… */
}
```

Then:

- **Delete** `reauth()`, the `silentTs` key, and every `prompt=none` path. Anything that called `reauth()` should call `refreshToken().catch(handleErr)` instead.
- **`boot()`**:
  ```js
  const ret = await handleAuthReturn();
  if (ret && ret.pending) return;
  if (!configured()) return showLogin();
  if (ret && ret.error) return showLogin(ret.error === 'access_denied' ? 'Sign-in was cancelled.' : 'Sign-in failed (' + ret.error + '). Please try again.');
  if (!store.get('sid')) {
    // Migration: people signed in with the old hourly tokens have 'email' but no 'sid'.
    return showLogin(store.get('email') ? 'S_Cal has been updated. Tap “Sign in with Google” once more so you stay signed in.' : '');
  }
  showApp(); switchTab('calendar');                // draw from cache straight away
  if (!tokenValid()) { try { await refreshToken(); } catch (e) { return handleErr(e); } }
  /* …existing loading… */
  ```
  The `userinfo` call in boot is no longer needed: `/auth/exchange` returns `email`.
- **`visibilitychange`**: replace `if (!tokenValid(5 * 60000)) { if (!editor) reauth(); return; }` with
  `if (!tokenValid(5 * 60000)) refreshToken().catch(() => {});` and carry on.
- **Migration:**
  - Old implicit-flow users have `gb_email` + `gb_token` but no `gb_sid`. The boot code above shows the login screen with a one-line explanation.
  - Their first code-flow sign-in uses `prompt=consent`, so a refresh token is guaranteed.
  - Their old `gb_token` is harmless and is overwritten.
  - No server-side migration is needed.
- **`signOut()`**:
  ```js
  async function signOut() {
    if (!confirm('Sign out of S_Cal?')) return;
    try { const reg = await navigator.serviceWorker?.ready; const s = await reg?.pushManager?.getSubscription(); await s?.unsubscribe(); } catch { /* ignore */ }
    const sid = store.get('sid');
    if (sid) { try { await worker('/auth/logout', { sid }); } catch { /* offline: session just expires */ } }
    ['token', 'sid', 'email', 'settings', 'settingsFileId', 'cals', 'draft', 'evc', 'pushOn'].forEach(store.del);
    location.reload();
  }
  ```
  `/auth/logout` also deletes the push subscription. It revokes the Google grant only when no other signed-in device shares it. Don't call Google's revoke endpoint from the client any more.
- **If `API` is empty** (config not updated yet), fall back to the old flow, or show "Setup not finished". Don't ship code-flow without `apiBase`.

The redirect URI is unchanged. Access tokens still last 1 hour. The app now gets new ones silently from `/auth/refresh`, with no visible redirect.

---

## 2. Push notifications (reminders + daily summary)

### 2a. Support detection (iOS only allows push in home-screen apps on iOS 16.4+)

```js
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
function pushSupport() {
  if (!API) return { ok: false, why: 'Notifications are not set up yet.' };
  if (isIOS && !isStandalone) return { ok: false, why: 'To get reminders, open S_Cal from its Home Screen icon (Share → Add to Home Screen).' };
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window))
    return { ok: false, why: isIOS ? 'Reminders need iOS 16.4 or newer. Update the iPhone in Settings → General → Software Update.' : 'This browser can’t show notifications.' };
  if (Notification.permission === 'denied') return { ok: false, why: 'Notifications are turned off for S_Cal. Turn them on in iPhone Settings → Notifications → S_Cal.' };
  return { ok: true };
}
```

### 2b. Turning on, from a button tap

`Notification.requestPermission()` **must** be called directly inside the tap handler, before any other `await`. Otherwise iOS ignores it. So ask permission first, then fetch the key.

```js
const urlB64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), (c) => c.charCodeAt(0));

function pushPrefs() {
  return {
    reminders: true,
    calendars: [...new Set([workCalId(), ...visibleCalIds()])].filter((c) => c !== 'primary'), // primary is always included
    dailySummary: S.dailySummary || null      // 'HH:MM' in her time zone, or null for off
  };
}

async function enablePush(btn) {               // call as onclick = () => enablePush(this)
  const sup = pushSupport(); if (!sup.ok) return toast(sup.why, 5000);
  const perm = await Notification.requestPermission();      // FIRST await in the tap handler
  if (perm !== 'granted') return toast('Notifications were not allowed.', 4000);
  try { await subscribePush(); store.set('pushOn', true); toast('Reminders are on ✓'); }
  catch (e) { handleErr(e); }
}

async function subscribePush(retry) {
  const { key } = await (await fetch(API + '/push/key')).json();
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
    throw e;
  }
}

async function disablePush() {
  try { const s = await (await navigator.serviceWorker.ready).pushManager.getSubscription(); await s?.unsubscribe(); } catch { /* ignore */ }
  try { await worker('/push/unsubscribe', { sid: store.get('sid') }); } catch { /* ignore */ }
  store.del('pushOn');
}
const testPush = () => worker('/push/test', { sid: store.get('sid') }).then(() => toast('Test sent, it should arrive in a few seconds')).catch(handleErr);
// When calendars shown / work calendar / daily-summary time change:
const syncPushPrefs = () => store.get('pushOn') && worker('/push/prefs', { sid: store.get('sid'), tz: TZ, prefs: pushPrefs() }).catch(() => {});
```

**On every boot**, after sign-in: if `store.get('pushOn') && Notification.permission === 'granted'`, call `subscribePush().catch(() => {})`.
- iOS sometimes drops subscriptions. Re-subscribing when permission is already granted needs no tap.
- It also keeps the time zone and calendar list current.

**Settings UI (suggested, large text):**
- "Reminders on this iPhone" switch → `enablePush` / `disablePush`.
- "Morning summary" time picker (`<input type="time">`, off by default) → `S.dailySummary`, then `saveSettings()` and `syncPushPrefs()`.
- "Send a test notification" button → `testPush`.
- Show `pushSupport().why` when unsupported.

**What she receives:**
- **Client appointment:** title `Mrs Tan · 10:00`, body `Hydrating facial · in 1 hour`.
- **Personal event:** title `Dentist · 09:30`, body `In 30 min`.
- **Daily summary:** title `Today: 3 appointments, first at 10:00`, then one line per appointment.

**How reminders are chosen:**
- Reminders follow each event's own popup reminder (the editor's "Reminder" field). If an event uses the default, the calendar's Google default applies.
- "No reminder" events stay silent.
- The Worker checks the primary calendar plus every id in `prefs.calendars`.
- If her iPhone's Calendar app is also signed into this Google account, she may get both alerts. She can turn off alerts for that account in iOS Settings → Calendar, or set the S_Cal reminder to "No reminder" in Google.

### 2c. Service worker (`sw.js`): add handlers and bump `V`

```js
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  // iOS: every push MUST show a notification, or Safari cancels the subscription.
  e.waitUntil(self.registration.showNotification(d.title || 'S_Cal', {
    body: d.body || '', tag: d.tag || undefined, data: { url: d.url || './' },
    icon: 'icon-192.png', badge: 'icon-192.png'
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './', self.registration.scope).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of wins) {
      if (c.url.startsWith(self.registration.scope)) {
        await c.focus();
        c.postMessage({ type: 'open-url', url });   // app opens the event without reloading
        return;
      }
    }
    await self.clients.openWindow(url);
  })());
});
```

### 2d. Opening the event from a notification (`app.js`)

The URL is `https://cynicalb0t.github.io/s-cal/?event=<eventId>&cal=<calendarId>` (both URI-encoded). The daily summary uses the bare app URL.

```js
async function openFromUrl(href) {
  const u = new URL(href, location.href);
  const id = u.searchParams.get('event'), cal = u.searchParams.get('cal');
  if (!id || !cal) return;
  history.replaceState(null, '', redirectUri());
  try {
    const raw = await api(`${CAL}/calendars/${encodeURIComponent(cal)}/events/${encodeURIComponent(id)}`);
    const ev = normEvent(raw, cal);
    switchTab('calendar'); /* optionally select ev.start's day */ openDetails(ev);
  } catch (e) { if (e.status === 404 || e.status === 410) toast('That event was deleted.'); else handleErr(e); }
}
navigator.serviceWorker?.addEventListener('message', (m) => { if (m.data && m.data.type === 'open-url') openFromUrl(m.data.url); });
// in boot(), after showApp() and once a token is available:
openFromUrl(location.href);
```

`handleAuthReturn` must leave `event`/`cal` in place; the version above does. That way a notification tapped while signed out still opens the event after sign-in.

---

## 3. Quick end-to-end check after deploying

1. Visit `<apiBase>/health` → `{"ok":true}`.
2. In the app:
   1. Sign out, then sign in. The consent screen lists Calendar + Drive.
   2. Close the app for over an hour, reopen it: there's no login and no redirect flash.
3. On the iPhone home-screen app:
   1. Settings → Reminders ON → Allow.
   2. Tap "Send a test notification". It arrives within seconds.
4. Make an appointment 20 minutes from now with a "15 min before" reminder. The notification arrives within about 5 minutes of the reminder time (the cron runs every 5 minutes). Tapping it opens that appointment.
