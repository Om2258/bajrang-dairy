# Bajrang Dairy — Amrit Ghee Online Store

An online store for **Amrit Shuddh Desi Ghee** by Bajrang Dairy: customers browse and buy ghee, pay online (Razorpay) or cash on delivery, and track delivery. It comes with three dashboards:

| Dashboard | URL | Who | What it does |
|---|---|---|---|
| Customer | `/account` | Anyone who signs up | Orders, live delivery tracking, cancel, buy again, invoices, addresses, profile |
| Owner | `/owner` | Shop owner | Sales overview, orders and delivery updates (courier + AWB), packing slips, CSV export, products and stock, customers, coupons, delivery/COD settings |
| Developer | `/developer` | You | System health, Razorpay keys and webhook, user roles and password resets, request/error logs, maintenance mode, DB backup, API reference |

## Run it

Needs **Node.js 22.5 or newer**.

```bash
npm install
cp .env.example .env   # then edit the values
npm start              # http://localhost:3000
```

On the first run it creates `data/store.db` with 6 sample products, 3 coupons (`WELCOME10`, `AMRIT100`, and `AMRIT150` — ₹150 off a first order above ₹999, advertised on the home page) and two staff logins taken from `.env`:

- Owner: `OWNER_EMAIL` / `OWNER_PASSWORD` (default `owner@bajrangdairy.test` / `owner123`)
- Developer: `DEV_EMAIL` / `DEV_PASSWORD` (default `dev@bajrangdairy.test` / `dev12345`)

These demo logins work **only in development**. With `NODE_ENV=production` the server refuses to create staff accounts unless `OWNER_PASSWORD` and `DEV_PASSWORD` are set (10+ characters, not the demo ones) — the demo passwords are public in this README.

## Payments

- **Razorpay** (UPI, cards, net banking, wallets): add your Key ID and Secret in Developer → Payments & Config, or in `.env`. Use `rzp_test_…` keys to test and `rzp_live_…` keys for real money. Payments are checked on the server with Razorpay's signature.
- **Webhook** (recommended): in the Razorpay dashboard add `https://YOUR-DOMAIN/api/webhooks/razorpay` with the events `payment.captured` and `order.paid`, and paste the webhook secret in the developer panel. This confirms payments even if the customer closes the browser.
- **Cash on delivery**: turn on/off and set a COD fee in Owner → Store Settings.
- **Demo payments**: while no Razorpay keys are set, checkout shows a "Test payment" option so you can try the full flow. It goes away by itself once keys are added, or you can turn it off in the developer panel.

## Policy pages

`/privacy-policy`, `/terms`, `/refund-policy`, `/shipping-policy` and `/contact` are linked in the footer, at checkout and at sign-up. Delivery charges, COD fee, delivery days and contact details on them come from **Owner → Store Settings**, so they always match checkout. Fill in **Business details** there (registered name, address, GSTIN, city for legal disputes) — anything missing shows in red. The wording is a starting draft: have the owner (ideally with a lawyer or CA) check that the return window, refund timings and dispatch times match how the business really works.

## Email & forgot password

Customers can reset a forgotten password from the login page. The reset link is emailed, works once, and expires after 30 minutes; resetting or changing a password signs out the account's other devices.

Emails need SMTP settings — either `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` environment variables (recommended on Vercel: the password stays out of the database) or **Developer → Email & Site** (host, port, username, password — from your domain's email provider, Brevo, or a Gmail App Password) and the **Site URL** of the live site (or `SITE_URL` in `.env`). Use **Send test** there to check. Until this is set, the forgot-password form tells customers to contact the store (support phone/email from Store Settings), and the developer can reset any password in Developer → Users & Roles.

## Delivery

The owner updates each order: *Order placed → Confirmed → Packed → Shipped → Out for delivery → Delivered*, and adds the courier name, AWB/tracking number and expected date. The customer sees a live tracker and timeline in their dashboard. Delivery fee, free-delivery limit, delivery time and serviceable pincodes are set in Owner → Store Settings.

To automate shipping later (Shiprocket, Delhivery API), call their API from the `PUT /api/owner/orders/:id` handler in `server.js` when the status becomes `packed` or `shipped`.

## Deploy on Vercel (free) with a Turso database

Vercel has no disk, so the database lives in [Turso](https://turso.tech) — hosted SQLite, same tables, free tier, no card.

1. Turso: sign up with GitHub → create a database (to keep your current data, upload `data/store.db`; otherwise start empty).
2. Vercel: sign up with GitHub → **Add New → Project** → import this repo → Deploy.
3. Connect the database: Turso dashboard → **Integrations → Vercel** (or Vercel → Storage → Turso). This adds `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` to the project. Redeploy.
4. Starting with an empty database? Also add `OWNER_EMAIL`, `OWNER_PASSWORD`, `DEV_EMAIL`, `DEV_PASSWORD` (10+ characters) in Vercel → Settings → Environment Variables before the first visit.

Locally nothing changes — without `TURSO_DATABASE_URL` the store keeps using `data/store.db`.

## Backend on Render (optional)

Vercel already runs the backend (the live store does not use Render). If you ever want the API on Render instead, `render.yaml` sets up a free Render web service (`bajrang-dairy-api`) that uses the same Turso database; then add a rewrite in `vercel.json` that forwards `/api/:path*` to it, so the browser still talks to one address.

1. On [render.com](https://render.com) → **New → Blueprint** → pick this repo.
2. Render asks for `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` and `SMTP_PASS` — copy them from Vercel → Settings → Environment Variables.
3. Add the `vercel.json` rewrite and push. Every `git push` redeploys both. The free plan sleeps after 15 minutes without visitors, so the first request after that takes about a minute.

After the first deploy: log in as developer, add Razorpay keys and the webhook (`https://YOUR-SITE/api/webhooks/razorpay`), set up email, and fill in Business details as owner.

## Going live checklist

1. Set a long random `APP_SECRET` in `.env`.
2. Change the default staff passwords.
3. Add live Razorpay keys and the webhook secret, then turn off demo payments.
4. Fill in Business details (Owner → Store Settings) and set up email + Site URL (Developer → Email & Site).
5. On the server set `NODE_ENV=production` (or `HOST=0.0.0.0`) — by default the app only accepts connections from the same computer. Host it with HTTPS (Render, Railway, a VPS with Nginx/Caddy, etc.). Keep the `data/` folder on persistent storage.
6. Download regular backups from Developer → Maintenance.

## Project layout

```
server.js        API: auth, products, cart pricing, orders, payments, dashboards
db.js            SQLite schema (local file or Turso), settings, seed data
public/          Website pages (no build step)
  index.html     Home + shop       product.html   Product page
  checkout.html  Checkout          login.html     Login / sign up
  account.html   Customer dashboard
  owner.html     Owner dashboard   developer.html Developer dashboard
  css/style.css  js/common.js      img/
data/            Database + secret (created automatically, not in git; DATA_DIR overrides the location)
render.yaml      Optional Render config for the backend API (not used by the live store)
vercel.json      Vercel config (clean page URLs, Mumbai region)
store-settings.json  Public store details (name, phone, email…) applied once whenever this file changes
scripts/         set-staff-login.js — change a staff email/password from the store computer
```
