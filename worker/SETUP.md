# S_Cal API — setup (Cloudflare dashboard, no command line)

About 15 minutes. You need: a free Cloudflare account, and access to the Google Cloud project that owns the S_Cal sign-in client.

Cloudflare moves its buttons around from time to time. If a label below doesn't match exactly, look for the nearest equivalent.

---

## Part A — Google Cloud (do this first)

1. Go to https://console.cloud.google.com/ and pick the S_Cal project (top bar).
2. **Make a client secret**
   1. Menu ☰ → **Google Auth Platform** → **Clients**.
   2. Click the web client `925685992314-mqu3f1cg…`.
   3. On the right, under **Client secrets**, click **Add secret**.
   4. **Copy the new secret now** and keep it somewhere safe for Part B step 5. Google only shows it once.
   5. Leave **Authorised redirect URIs** as it is (`https://cynicalb0t.github.io/s-cal/`). The new sign-in flow uses the same address.
   6. Click **Save**.
3. **Add the photo scope** (a later feature needs it)
   1. **Google Auth Platform** → **Data Access** → **Add or remove scopes**.
   2. Find `…/auth/drive.file` ("See, edit, create and delete only the specific Google Drive files you use with this app"), tick it, click **Update**, then **Save**.
   3. Make sure these are still listed: `openid`, `…/auth/userinfo.email`, `…/auth/calendar`, `…/auth/drive.appdata`.
4. **Publish the app. This step matters.**
   1. **Google Auth Platform** → **Audience**.
   2. If **Publishing status** says **Testing**, click **Publish app** → **Confirm**.
   3. Why: while an app is in "Testing", Google expires its sign-ins after **7 days**, so she would keep getting signed out. A published app that hasn't been verified works fine for a handful of people. The only difference is that Google shows a "Google hasn't verified this app" screen when she signs in. She taps **Advanced** → **Go to S_Cal**. You don't need to submit it for verification.

---

## Part B — Cloudflare Worker

1. **Sign in** at https://dash.cloudflare.com/.
2. **Create the Worker**
   1. Left menu → **Compute (Workers)** → **Workers & Pages**. Older layouts just say **Workers & Pages**.
   2. Click **Create** → **Workers** tab → **Start with Hello World!** (it may be called "Create Worker").
   3. Set **Worker name** to `s-cal-api`.
   4. Click **Deploy**.
   5. On the success page, note the address it shows, e.g. `https://s-cal-api.<your-subdomain>.workers.dev`. **This is the API URL** the app needs.
3. **Paste the code**
   1. Click **Edit code**. Older layouts: **Quick edit**.
   2. In the editor, select everything in `worker.js` and delete it.
   3. Paste the whole contents of `worker/worker.js` from the repo.
   4. Click **Deploy** (top right) → **Save and deploy** if it asks.
   5. Go back with the ← arrow at top left.
4. **Create the storage (KV) and connect it**
   1. Left menu → **Storage & Databases** → **Workers KV** (or **KV**).
   2. Click **Create instance** (or **Create a namespace**), name it `scal-kv`, then **Create**.
   3. Go back to **Workers & Pages** → `s-cal-api` → **Bindings** tab. Older layouts: **Settings** → **Bindings**.
   4. Click **Add binding** → **KV namespace** → **Add binding**.
   5. Set **Variable name** to `SCAL_KV`. It must be exactly this, in capitals.
   6. Set **KV namespace** to `scal-kv`.
   7. Click **Add binding** (or **Save**).
5. **Add the Google settings**
   1. `s-cal-api` → **Settings** → **Variables and Secrets** → **Add**.
   2. Add the client ID as plain text:
      - **Type:** Text
      - **Variable name:** `GOOGLE_CLIENT_ID`
      - **Value:** `925685992314-mqu3f1cg89re7dupu5e0t0ivem7ccgdu.apps.googleusercontent.com`
   3. Click **Add** again and add the secret:
      - **Type:** **Secret**
      - **Variable name:** `GOOGLE_CLIENT_SECRET`
      - **Value:** the secret you copied in Part A step 2.4
   4. Click **Deploy** (or **Save and deploy**).
6. **Add the 5-minute timer (cron trigger)**
   1. `s-cal-api` → **Settings** → **Trigger events** (older layouts: **Triggers**) → **Add** → **Cron Triggers**.
   2. Choose **Custom** / "Cron expression", enter `*/5 * * * *`, then **Add**.
   3. This makes the Worker check every 5 minutes for reminders that are due.
7. **Check it works**
   1. In a browser, open `https://s-cal-api.<your-subdomain>.workers.dev/health`. You should see `{"ok":true}`.
   2. Open `…/push/key`. You should see `{"key":"B…"}`. This also creates the Worker's notification keys the first time; nobody has to handle a private key.
   3. To find the URL again later: `s-cal-api` → **Settings** → **Domains & Routes**, the `workers.dev` entry.
8. **Give the API URL to whoever updates the app.** It goes into `config.js` as `apiBase`; see `CLIENT_NOTES.md`.

### Optional: testing from a laptop

To test the app from a laptop on `http://127.0.0.1:<port>`, add a Text variable `ALLOW_LOCAL` = `1`. **Delete it again afterwards.**

---

## What's stored, and limits

The Worker keeps everything in KV:
- **Session records**: the Google refresh token, her email, and her notification settings. The key is a hash of the session id, so the stored key alone can't be used to sign in.
- **Notification keys**: the Worker's own key pair.
- **"Already sent" markers**: these expire by themselves after 2 days.

The Google client secret only exists as a Cloudflare secret. The refresh token never leaves the Worker; the app only ever receives short-lived (1 hour) access tokens.

**Free plan:** 100,000 requests/day, 1,000 KV writes/day, and cron triggers are included. A single user uses well under 5% of this. Each reminder sent costs one KV write.

**Logs:** Worker → **Observability / Logs** shows only status codes, e.g. `cron {"sessions":1,"sent":2,...}`. Tokens are never logged.

**To sign everyone out / start fresh:** delete the KV namespace contents (Workers KV → `scal-kv` → delete the keys). Deleting the `vapid` key means every phone must turn notifications on again.

**If the client secret leaks:**
1. Google Auth Platform → Clients → add a new secret.
2. Update `GOOGLE_CLIENT_SECRET` in Cloudflare.
3. Delete the old secret in Google.
