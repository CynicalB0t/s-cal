# S_Cal

A calendar and income tracker for a home facial business. It works as a home-screen app on iPhone and costs nothing to run.

- All her data stays in her own Google account. Appointments go in Google Calendar, and saved lists go in a hidden Google Drive folder.
- Hosting is free on GitHub Pages, and there's no server or database.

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
Reminders are sent by Google Calendar. On her iPhone, install the **Google Calendar** app, sign in with the same account and allow notifications.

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

## Releasing an update
Bump the version number in four places so phones pick it up on next open: `const V` in `sw.js`, `APP_VERSION` in `app.js` (this is the version shown in Settings and in error logs), and the `?v=` numbers on `styles.css`, `config.js` and `app.js` in `index.html`.
