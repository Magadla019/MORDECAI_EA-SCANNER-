# SERIES X ULTRA

Smart Money Concepts market scanner and manual-trading signal dashboard.

**This is not an auto-trading bot.** It reads your MT5 account/market data, analyzes
chart screenshots with AI, and shows you BUY/SELL signals with entry/SL/TP/confidence.
**You** place every trade yourself in MT5. Nothing in this codebase opens, closes, or
modifies a trade — there is no such function anywhere in the EA or backend.

No system can guarantee trading profit, including this one. Confidence scores describe
pattern confluence, not certainty of outcome.

## What's in this repo

```
mt5-ea/      SERIES_X_ULTRA_SCANNER.mq5  — read-only EA, pushes data from MT5 to your backend
backend/     Node.js + Express API + SQLite — auth, sync, AI screenshot analysis, performance
frontend/    Installable PWA (add-to-home-screen) — the dashboard you designed
```

## 1. Push this to GitHub

```bash
cd series-x-ultra
git init
git add .
git commit -m "Initial SERIES X ULTRA scaffold"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/series-x-ultra.git
git push -u origin main
```

`backend/.env` is git-ignored on purpose — never commit real secrets.

## 2. Deploy the backend

Any Node host works (Railway, Render, Fly.io, a VPS). Example with Render:

1. Create a new **Web Service**, point it at this repo, root directory `backend/`.
2. Build command: `npm install`. Start command: `npm start`.
3. Add environment variables from `backend/.env.example`:
   - `JWT_SECRET` — generate with `openssl rand -hex 32`
   - `ANTHROPIC_API_KEY` — from https://console.anthropic.com
   - `ALLOWED_ORIGINS` — the URL you'll host the frontend at (step 3)
4. Deploy. Note the resulting URL, e.g. `https://seriesx-backend.onrender.com`.

The AI screenshot analysis costs a small amount per call through the Anthropic API
(pay-as-you-go) — it isn't free-tier by default.

## 3. Deploy the frontend (installable app / "add to home screen")

Easiest option — GitHub Pages, since it's already in this repo:

1. In your GitHub repo: **Settings → Pages → Deploy from branch → main → `/frontend`**.
2. Your app will be live at `https://YOUR_USERNAME.github.io/series-x-ultra/`.
3. Open that URL on your phone in Chrome → menu → **Add to Home screen**.
   The SERIES X ULTRA icon (from your uploaded image) will appear as an app icon.
4. In the app, go to **Settings** and paste in your backend URL from step 2.

## 4. Connect MT5

Two ways, pick per client:

### Option A — Login (no laptop/VPS needed, recommended for most clients)

1. Have the client's MT5 **login, password, server and broker name** ready (works for live and demo accounts).
2. In the app: **☰ menu → MT5 Connection → LOGIN tab**, enter the broker,
   account number, password, and server name (e.g. `AccuMarkets-Live`), tap
   **LINK MT5 ACCOUNT DETAILS**.
3. Under the hood this uses [MetaApi.cloud](https://metaapi.cloud) to run the
   actual MT5 session in their infrastructure — nothing needs to run on the
   client's device. To enable it:
   - Sign up free at metaapi.cloud, generate an API token
   - In `backend/.env`, set `METAAPI_TOKEN` and generate `CREDENTIAL_ENCRYPTION_KEY`
     with `openssl rand -hex 32`
   - `npm install metaapi.cloud-sdk` inside `backend/`
   - Redeploy the backend
   - MetaApi has a free tier for a handful of accounts; beyond that it's a
     paid subscription — check their current pricing before onboarding many clients.

### Option B — EA (for clients who do run MT5 themselves, or you run it for them on a VPS)

1. In the app: **☰ menu → MT5 Connection → EA / VPS tab → Generate Pairing Token**. Copy it.
2. Open `mt5-ea/SERIES_X_ULTRA_SCANNER.mq5` in MetaEditor, compile it, attach it to any
   chart in MT5 (doesn't need to be a laptop — a cheap Windows VPS, ~$5-15/mo,
   works fine and runs 24/7 independent of anyone's personal device).
3. Set its inputs: `InpBackendURL` = your backend URL, `InpDeviceToken` = the pairing token.
4. In MT5: **Tools → Options → Expert Advisors → Allow WebRequest for listed URL**, add
   your backend URL.

Either way, the dashboard's connection dot turns green only once real data has
arrived — it's never faked.

## 5. Use it

- **START** activates the scanner engines and MT5/cloud sync. **STOP** pauses them —
  it never touches open MT5 positions.
- **Analytics / Smart Money Scanner** — pick a symbol, enter your balance/lot/risk/target,
  upload a chart screenshot, and the AI returns entry/SL/TP1-3/RR/confidence with its
  reasoning. If the screenshot doesn't have enough visible data, it says so instead of
  guessing.
- **Live Trading** shows your real open positions and floating P/L.
- **Performance** shows real synced trade history only — nothing here is fabricated.
- If your phone is off or the app is closed, pressing START next time triggers a
  catch-up sync of real MT5 history since the last successful sync.

## What's genuinely production-grade here vs. what still needs work

Built and working: auth, MT5 pairing (no password ever stored), account/position/history
sync with dedup, AI screenshot analysis with an insufficient-data path, signal storage,
real-data-only performance analytics, the full dashboard UI, theming, PWA installability.

Still worth doing before trusting this with a live account:
- Load-test the sync endpoints if you'll run multiple MT5 accounts
- Add 2FA / stronger session handling if this will hold real account data long-term
- Broker symbol-suffix normalization (`.mic`, `m`, etc.) — the EA reports whatever
  symbol name your broker uses; add a mapping table in the backend if you want unified
  display names across brokers
- News-calendar integration (the spec's News Engine) needs a real economic-calendar
  API key, which isn't wired up yet
- Chart-object visualization (drawing zones on a live chart) isn't built — the current
  version returns levels as data, not an annotated chart image

---

## Five-account control centre (v2)

**How the pieces fit**

```
 Phone app (control centre)  <──HTTPS──>  Backend  <──HTTPS (EA polls every 5 s)──>  EA in each MT5 terminal (VPS)
 START/STOP, symbols, limits,             stores per-account         one EA + one token per account:
 EXECUTE, balances, P/L                   settings + command queue   strategy, SL/TP, lot size, order placement
```

* The app never trades by itself. It stores **per-account** settings and queues instructions. The EA running in your own terminal reads them, re-checks them, trades, and reports back.
* Five slots = five rows. Each slot has its own token, credentials, allowed symbols, max positions and max lot. Nothing is copied between slots.
* **Connect** (password login) lets the backend read balance/P&L/symbols through MetaApi. The **EA** (token) is what actually trades. Use both on each account. MetaApi's plan limits how many cloud accounts you can link; check their pricing for 5.
* Account type (LIVE/DEMO) is read from MetaApi when available and **verified by the EA** (`ACCOUNT_TRADE_MODE`) as soon as it connects.

**Per account, on the VPS**

1. Copy `mt5-ea/SeriesXBridge.mqh` and `SERIES_X_ULTRA_EA.mq5` into `MQL5/Experts/`, compile in MetaEditor.
2. Tools → Options → Expert Advisors → tick *Allow WebRequest* and add your backend URL.
3. In the app: MT5 → tap the account card → connect → **EA TOKEN** → copy.
4. Attach the EA to a chart on that account's terminal; set `SX_BackendURL` and `SX_Token`.
5. In the app open **Quotes**, pick symbols / max positions / max lot, **Save**, then press **START**.

**Using your own existing EA instead:** add `#include "SeriesXBridge.mqh"`, call `SX_Init()` in `OnInit`, `EventSetTimer(1)`, `SX_OnTimer()` in `OnTimer`, and before opening a trade check `if(!SX_CanOpen(_Symbol)) return;` and `lots = SX_CapLots(_Symbol, lots);`. Your strategy stays exactly as it is.

**Safety rules built in**

* STOP only stops *new* trades; it never closes positions.
* A scanner signal older than `SIGNAL_TTL_SEC` (default 180 s) is never executed.
* Each EXECUTE is idempotent per account (unique key + order comment `SX-xxxxxxxx`), so retries cannot double-trade.
* The EA refuses an EXECUTE if the symbol is not allowed, the price has left the entry zone, SL/TP are on the wrong side, max positions is reached, or the lot would risk far more than intended.
* A token only works for the account it was first paired with.

---

## Licences and the Admin area (inside the app)

* There is no separate admin website. In the app, tap **Admin** (on the activation screen, or at the bottom of Settings) and enter the password you set as `ADMIN_PASSWORD` in the server's `.env` file. The password is checked on the server only; it is never stored in the app.
* **Generate key** gives a Client ID + key to send to the client. The key is shown **once**; only a scrambled copy is stored.
* The client opens the app, enters ID + key, and presses **Activate**. The first phone to do so is locked in; another phone is refused.
* **New phone** lets a client move to a new phone. **New key** replaces a leaked key. **Revoke** locks the client out at once and stops their EAs. **+ Days** extends an expiry. **Stop all EAs** is a kill switch (open trades are never closed).
* To use the app yourself, create a licence for yourself and activate it on your phone.
* Never change `JWT_SECRET` after creating licences: it is also used to check licence keys.
* Back up `seriesx.db` regularly. It holds your licences and every client's settings.
* Put your server address in `frontend/config.js` (`SERIESX_BACKEND_URL`) before sharing the app.


---

## Hosting on Render (free plan for testing)

* The backend folder goes in a **private** GitHub repository. Render builds it with `npm install` and starts it with `npm start`.
* Free plan: the server sleeps after 15 minutes without visits, and its database can reset on a restart. The EA visits the server every 5 seconds, which keeps it awake. Licence tokens are stable, and `SEED_LICENSE_ID` / `SEED_LICENSE_KEY` recreate one owner licence automatically after a reset.
* Paid plan: add a Render disk (mount `/var/data`) and set `DB_PATH=/var/data/seriesx.db` so data is kept.


_Note: all files sit directly inside `backend/` and `frontend/` (no sub-folders), so they can be uploaded to GitHub with a plain drag-and-drop of files. Route files are named `route-*.js`, helper files `lib-*.js`._


---

## v3: per-pair limits, durations, affiliate, live numbers

* **Quotes:** every pair has its own lot and maximum positions. The lot is corrected to the broker's minimum / step for that pair. Saving never leaves the screen.
* **Durations:** each licence has its own duration (3 d, 5 d, 30 d, 3 m, 6 m, 1 y, lifetime). The clock starts when the client activates. When it ends the app shows "pay to continue" and the EA stops. Admin > Clients > RENEW adds time.
* **Affiliate:** every client has a permanent reference code (`SXR-...`). Commission is paid once, on the referred client's first payment (amount entered when you generate or renew the key): 10% (0-99 paying referrals), 20% (100-199), 40% (200-299), 49.5% (300+). Minimum withdrawal R1,000 (USD shown at a live rate). Bank transfer (South Africa) or PayPal (international). You pay by hand, then press MARK AS PAID in Admin > Affiliate.
* **Live:** the EA reports every 2 seconds and the Live Trading page refreshes every 2 seconds. Closed trades are sent to the Performance page.
* Optional server settings: `FALLBACK_USD_PER_ZAR` (default 0.054) is used only if the live exchange-rate lookup fails.
