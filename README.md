# S_Cal

A calendar and income tracker for a home facial business. It works as a home-screen app on iPhone and costs nothing to run.

- All her data stays in her own Google account. Appointments go in Google Calendar, and saved lists go in a hidden Google Drive folder.
- Hosting is free on GitHub Pages. A small free Cloudflare Worker (`worker/`) keeps her signed in and sends reminders. It's optional: the app works without it.

## One-time setup

### 1. Turn on GitHub Pages
In this repository, go to **Settings → Pages**. Under **Source**, choose **Deploy from a branch**, pick **main** and **/ (root)**, then tap **Save**.
The app will be live at `https://cynicalb0t.github.io/s-cal/` in about a minute.

### 2. Create a Google sign-in (free, about 15 minutes, easier on a computer)
1. Go to <https://console.cloud.google.com/>, create a project and call it **S_Cal**.
2. Open **APIs & Services → Library** and enable the **Google Calendar API** and the **Google Drive API**.
3. Open **Google Auth Platform**, also called the **OAuth consent screen**, then tap **Get started**.
   - App name: S_Cal. Support email: yours.
   - Audience: **External**.
   - Contact email: yours. Agree to the terms, then tap **Create**.
4. Under **Audience**, tap **Publish app** and confirm. Skipping this step means she has to sign in again every week.
5. Under **Clients**, tap **Create client** and choose **Web application**.
   - **Authorised JavaScript origins**: `https://cynicalb0t.github.io`
   - **Authorised redirect URIs**: `https://cynicalb0t.github.io/s-cal/`
   - Tap **Create** and copy the **Client ID**.
6. Paste the Client ID into `config.js` in this repository.

### 3. Install on Mum's iPhone
1. Open `https://cynicalb0t.github.io/s-cal/` in **Safari**.
2. Tap **Share**, then **Add to Home Screen**, then **Add**.
3. Open S_Cal from her home screen and tap **Sign in with Google**.
4. Google will warn that it "hasn't verified this app". Tap **Advanced**, then **Go to S_Cal**, then **Continue**. This only happens the first time.

### 4. Reminders
- **Until the S_Cal server is switched on** (`apiBase` empty in `config.js`), reminders come from Google Calendar. On her iPhone, install the **Google Calendar** app, sign in with the same account and allow notifications.
- **With the server on**, S_Cal sends its own reminders. See "Switching on the S_Cal server" below.

### 5. Move her old iPhone (iCloud) events into Google Calendar
1. On a computer, go to icloud.com, open **Calendar**, and turn on **Public Calendar** under the share icon for her calendar. Copy the link.
2. Paste the link into the browser's address bar and change `webcal://` to `https://`. A `.ics` file will download.
3. Go to calendar.google.com, open **Settings → Import & export → Import**, and choose that file.
4. Back on icloud.com, turn **Public Calendar** off again.
5. On her iPhone, go to **Settings → Calendar → Accounts**, add her Google account and turn on Calendars. Then set **Default Calendar** to her Google calendar, so new events go to Google.

## Using the app (version 9)
- **Bigger text and high contrast**: go to **Settings → Text and colours**. Pick **Large**, **Extra large** or **Huge**, and turn on **High contrast** for black text on white with thick borders. The choice is saved on the phone and in her Google account. If she hasn't picked one, the app follows the iPhone's own text size.
- **Next appointment**: a card at the top of the current month shows the next client in the coming 7 days: when, who, service, phone, any allergy note, and big **Call** and **WhatsApp** buttons. Tap the card to open the appointment.
- **Paid or unpaid**: each client appointment has a **Paid** switch, in the editor and on the appointment page. New appointments start as unpaid. Finished appointments that haven't been paid show a red **UNPAID** badge, and **Reports** lists everything still owed at the top, with the total. Older appointments count as paid if a payment method was chosen.
- **Customers**: each customer page shows **Last visit … ago**, keeps **Upcoming** bookings apart from past **Visits**, and has an **Important / allergies** box. What she types there shows in red on the customer's appointments, in the editor and on the Next appointment card.
- **Services & prices**: go to **Settings → Services & prices** to add, edit, delete or reorder services (name, price, minutes) and products (name, price). In the editor, tap one of the **Tap to add** buttons, or type a saved name, and the price and end time fill in. She can still change them.
- **Undo**: deleting an event happens straight away, and an **Undo** button shows for 6 seconds.
- **Customer list in Excel**: go to **Settings → Export customer list (Excel)**.
- **Diagnostics (for you)**: errors are saved quietly to `errors.json` in her Drive's hidden app folder. To see the last few, tap **S_Cal version 9** at the bottom of Settings 5 times, then tap **Copy**.

## Using the app (version 10)
- **Haven't visited lately**: on **Customers**, tap **Haven't visited lately**. It lists customers whose last visit was more than 6 weeks ago and who have nothing booked. Each one has a big **WhatsApp** button with a ready message she can change before sending, a **Call** button, and **Hide for 30 days**. Change the number of weeks and the message in **Settings → Haven't visited lately**. `{name}` in the message becomes the customer's name.
- **Reports, compared**: each report now compares income, appointments and customers with the period before and with the same dates last year. Changes show as ▲/▼ with words, for example "12% more than last month". If the period is still running, the comparison only goes up to today. There's also average spend per customer, products' share of income, income per month for the last 12 months, busiest days of the week, busiest hours and top services by income.
- **Chinese names in the PDF**: these now print correctly. The first PDF with such names downloads a font of about 2 MB. If it can't load, the PDF is still made and a message suggests **Export Excel**, which always shows names exactly.
- **Repeating appointments**: in the editor, under the dates, set **Repeat** to every week, every 2, 3 or 4 weeks, every month (same date) or **Custom** (every N days, weeks or months). **End repeat** can be never, after a number of times, or on a date. When she edits or deletes one day of a repeating appointment, S_Cal asks: **This event only**, **This and all following**, or **All events**. Marking one day as paid, or changing its products, only changes that day.
- **Packages**: open a customer, then under **Packages** tap **+ Add package**, for example "10 Facials", 10 sessions, S$800, date bought and an optional expiry. When she books that customer, she turns on **Use package session**. The service then shows as **Package** (S$0), so income isn't counted twice. The package price counts as income on the day it was bought, under **Packages sold** in Reports. The customer page, the editor, the appointment and the Next appointment card show "6 of 10 left", with a warning when 1 is left or the package has expired. Deleting an appointment gives the session back.
- **Photos**: open a customer, then under **Photos** tap **📷 Add photo**. She can take a photo or choose several from her library, and pick **Before**, **After** or her own label, and a date. An appointment's page also has **Add photo**, which tags the photo to that customer and visit. The customer page shows all of that customer's photos; tap one to see it full screen, swipe or tap ◀ ▶, or **Delete** (with Undo). The Customers list shows 📷 and the number of photos. Photos are made smaller (max 1600 px) and saved only in her own Google Drive, in a folder called **S_Cal Photos**. They are never in this repository or on any server. The first time, Google asks her to allow S_Cal to save files in Drive.
- **Reminders on this iPhone** (once the server is on): go to **Settings → Reminders on this iPhone**, then tap **Turn on reminders** and **Allow**. There she can also send a test notification, turn on a morning summary at a time she picks, and choose which calendars to be reminded about. Each reminder uses the event's **Alert** time. Tapping a notification opens that appointment. This needs S_Cal opened from the Home Screen icon, on iOS 16.4 or newer.

## Using the app (version 18)
- **One endless calendar**: months are stacked and she scrolls up and down, across years without limit (a big year heading shows before each January). The month and year at the top of the screen show in the title bar. There are no sideways swipes and no separate year page. **Today** scrolls back to this month.
- **One tap opens a day**. In the day view, the big **‹ ›** buttons beside the date go to the previous or next day (or tap a day in the week strip). Scrolling the hours never changes the day.
- **What was sold, in green**: the day view, the list view and the Next appointment card show the services and products (for example "Hydrating facial · Vitamin C serum ×2") and the amount made, in dark green.
- **Singapore public holidays** show in the calendar: the name in the day square (red date), a banner in the day view and a row in the list view. They don't count as events. S_Cal adds Google's "Holidays in Singapore" calendar to her account once. Turn them off in **Settings → Show calendars → Singapore public holidays**.
- **Reminders**: new appointments and events start with two reminders, **1 day before** and **1 hour before**. In the editor (under the date and time) she can remove them with **−** or tap **+ Add reminder** (up to 5). Change the starting reminders in **Settings → Default reminders**. Older events keep their own reminders; one that uses Google's default shows **Google default**, with a button to switch to 1 day + 1 hour.
- **Removed in version 18**: the Customers page (customer list and pages, "Haven't visited lately", customer Excel export, rebuild list, delete customer), Important / allergies, packages and photos. Typing a customer's name when booking still suggests past customers and fills in their phone. Old appointments paid with a package still show their services. S_Cal no longer asks for Google Drive file access (only Calendar and its own hidden app folder).

## Switching on the S_Cal server (Cloudflare Worker)
The Worker in `worker/` is already deployed at `https://s-cal-api.s-cal-app.workers.dev` (setup in `worker/SETUP.md`). The app only uses it when `apiBase` is set in `config.js`:

```js
window.APP_CONFIG = {
  clientId: '…',
  apiBase: 'https://s-cal-api.s-cal-app.workers.dev'   // no trailing slash; '' = old sign-in, no reminders
};
```

- **With `apiBase` empty**, everything works as before: hourly Google tokens renewed by a quick redirect, and no S_Cal reminders. Settings shows "Coming soon" for reminders.
- **With `apiBase` set**, sign-in uses Google's authorization-code flow with PKCE, and the Worker keeps the long-lived refresh token. She stays signed in with no redirects, and push reminders become available.
- **Switching over**: anyone already signed in sees the sign-in screen **once**, with the message "S_Cal has been updated…". After that they stay signed in. Anything she was typing in the editor is kept and comes back after signing in.
- **Before switching**: check that `<apiBase>/health` shows `{"ok":true}`, and that `GOOGLE_CLIENT_SECRET` is set in the Worker. Bump the version (below) when changing `config.js`, so phones load the new setting.

## Releasing an update
Bump the version number in four places so phones pick it up on next open: `const V` in `sw.js`, `APP_VERSION` in `app.js` (this is the version shown in Settings and in error logs), and the `?v=` numbers on `styles.css`, `config.js` and `app.js` in `index.html`.
