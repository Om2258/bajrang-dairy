// Database layer — SQLite through libSQL.
//  • On your computer it uses the file data/store.db (nothing to set up).
//  • On Vercel (or any host without a disk) set TURSO_DATABASE_URL + TURSO_AUTH_TOKEN and it uses a hosted Turso
//    database instead — same SQL, so the store works the same everywhere.
const { createClient } = require('@libsql/client');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'store.db');
const REMOTE_URL = process.env.TURSO_DATABASE_URL || process.env.LIBSQL_URL || '';
if (!REMOTE_URL && (process.env.VERCEL || process.env.RENDER)) {
  throw new Error('No database: set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN (Turso) on this host — its disk is wiped on every deploy.');
}
if (!REMOTE_URL) fs.mkdirSync(DATA_DIR, { recursive: true });
const client = REMOTE_URL
  ? createClient({ url: REMOTE_URL, authToken: process.env.TURSO_AUTH_TOKEN || process.env.LIBSQL_AUTH_TOKEN })
  : createClient({ url: 'file:' + DB_PATH });

// ---------- tiny query helpers: await db.get / db.all / db.run, and db.tx for transactions ----------
const toArgs = (a) => {
  const args = a.length === 1 && a[0] && typeof a[0] === 'object' && !Array.isArray(a[0]) ? a[0] : a;
  if (Array.isArray(args)) return args.map((v) => (v === undefined ? null : v));
  return Object.fromEntries(Object.entries(args).map(([k, v]) => [k, v === undefined ? null : v]));
};
const toRow = (r, row) => Object.fromEntries(r.columns.map((c, i) => [c, typeof row[i] === 'bigint' ? Number(row[i]) : row[i]]));
function handle(h) {
  const exec = (sql, a) => h.execute({ sql, args: toArgs(a) });
  return {
    async get(sql, ...a) { const r = await exec(sql, a); return r.rows.length ? toRow(r, r.rows[0]) : undefined; },
    async all(sql, ...a) { const r = await exec(sql, a); return r.rows.map((row) => toRow(r, row)); },
    async run(sql, ...a) {
      const r = await exec(sql, a);
      return { changes: r.rowsAffected, lastInsertRowid: r.lastInsertRowid == null ? undefined : Number(r.lastInsertRowid) };
    },
  };
}
const db = {
  ...handle(client),
  exec: (sql) => client.executeMultiple(sql),
  remote: Boolean(REMOTE_URL),
  // runs fn(q) inside one write transaction; q has the same get/all/run helpers
  async tx(fn) {
    const t = await client.transaction('write');
    try { const out = await fn(handle(t)); await t.commit(); return out; }
    catch (e) { try { await t.rollback(); } catch { /* already closed */ } throw e; }
    finally { t.close(); }
  },
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  phone TEXT,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'customer',   -- customer | owner | developer
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  tagline TEXT,
  description TEXT,
  category TEXT,
  size_label TEXT,
  price INTEGER NOT NULL,          -- in rupees
  mrp INTEGER,
  stock INTEGER NOT NULL DEFAULT 0,
  image TEXT,
  badge TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS addresses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, phone TEXT NOT NULL,
  line1 TEXT NOT NULL, line2 TEXT,
  city TEXT NOT NULL, state TEXT NOT NULL, pincode TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS coupons (
  code TEXT PRIMARY KEY,
  type TEXT NOT NULL DEFAULT 'percent',   -- percent | flat
  value INTEGER NOT NULL,
  min_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_no TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  items_json TEXT NOT NULL,
  subtotal INTEGER NOT NULL,
  discount INTEGER NOT NULL DEFAULT 0,
  delivery_fee INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL,
  coupon TEXT,
  payment_method TEXT NOT NULL,           -- razorpay | cod | demo
  payment_status TEXT NOT NULL DEFAULT 'pending', -- pending | paid | failed | refunded
  razorpay_order_id TEXT,
  razorpay_payment_id TEXT,
  status TEXT NOT NULL,                   -- pending_payment | placed | confirmed | packed | shipped | out_for_delivery | delivered | cancelled
  stock_reserved INTEGER NOT NULL DEFAULT 0,
  address_json TEXT NOT NULL,
  courier TEXT, tracking_no TEXT, expected_delivery TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL, note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL, method TEXT, path TEXT, status INTEGER, ms INTEGER,
  user_id INTEGER, ip TEXT, msg TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
CREATE INDEX IF NOT EXISTS idx_logs_created ON logs(created_at);
`;

// ---------- password hashing (scrypt) ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(pw, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const test = crypto.scryptSync(pw, salt, 64);
  const known = Buffer.from(hash, 'hex');
  return known.length === test.length && crypto.timingSafeEqual(known, test);
}

// ---------- settings ----------
const DEFAULT_SETTINGS = {
  store_name: 'Bajrang Dairy',
  tagline: 'Vedic Heritage Since 1998',
  announcement: 'Free delivery on orders above ₹999 · Fresh batches churned every week',
  support_phone: '+91 90000 00000',
  support_email: 'care@bajrangdairy.in',
  fssai_no: '12723055000123',
  delivery_fee: '60',
  free_delivery_above: '999',
  cod_enabled: '1',
  cod_fee: '30',
  serviceable_pincodes: '',          // comma-separated prefixes; empty = all India
  delivery_days: '3-6',
  razorpay_key_id: '',
  razorpay_key_secret: '',
  razorpay_webhook_secret: '',
  demo_payments: '1',                // allow test "demo" payment when Razorpay keys are missing
  maintenance_mode: '0',
  // business details shown on the policy & contact pages
  legal_name: '',
  business_address: '',
  gstin: '',
  jurisdiction_city: '',
  support_hours: 'Mon–Sat, 10 am – 7 pm',
  return_window_hours: '48',
  site_url: '',                      // public address, e.g. https://bajrangdairy.in (used in emailed links)
  // outgoing email (SMTP) for password resets and notifications
  smtp_host: '',
  smtp_port: '587',
  smtp_user: '',
  smtp_pass: '',
  mail_from: '',
};
const HIDDEN_SETTINGS = ['app_secret', 'store_settings_applied'];

// Settings are read on most requests; keep them for a few seconds so a hosted database isn't asked every time.
let settingsCache = null, settingsAt = 0;
async function getSettings() {
  if (!settingsCache || Date.now() - settingsAt > 3000) {
    const out = {};
    for (const r of await db.all('SELECT key, value FROM settings')) if (!HIDDEN_SETTINGS.includes(r.key)) out[r.key] = r.value;
    settingsCache = out; settingsAt = Date.now();
  }
  const out = { ...settingsCache };
  // env vars override stored payment keys (recommended for production)
  if (process.env.RAZORPAY_KEY_ID) out.razorpay_key_id = process.env.RAZORPAY_KEY_ID;
  if (process.env.RAZORPAY_KEY_SECRET) out.razorpay_key_secret = process.env.RAZORPAY_KEY_SECRET;
  if (process.env.RAZORPAY_WEBHOOK_SECRET) out.razorpay_webhook_secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  // outgoing email can also come from env (e.g. Vercel → Settings → Environment Variables), keeping the password out of the database
  for (const k of ['smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass', 'mail_from']) {
    const v = process.env[k.toUpperCase()];
    if (v) out[k] = v.replace(/\s+/g, k === 'smtp_pass' ? '' : ' ').trim(); // Gmail shows App Passwords in groups of 4 with spaces
  }
  return out;
}
async function setSetting(key, value) {
  await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value ?? ''));
  settingsCache = null;
}

// ---------- seed ----------
async function seed() {
  const prod = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL || process.env.RENDER);
  const staff = [
    ['Store Owner', process.env.OWNER_EMAIL || 'owner@bajrangdairy.test', process.env.OWNER_PASSWORD, 'owner123', 'owner'],
    ['Developer', process.env.DEV_EMAIL || 'dev@bajrangdairy.test', process.env.DEV_PASSWORD, 'dev12345', 'developer'],
  ];
  for (const [name, email, envPw, devDefault, role] of staff) {
    // only for a brand-new store: once an owner / developer exists (even with a changed email), never add another
    if (await db.get('SELECT id FROM users WHERE email = ? OR role = ?', email.toLowerCase(), role)) continue;
    // The demo passwords are public (README / GitHub), so a live site must never be created with them.
    if (prod && (!envPw || envPw.length < 10 || envPw === devDefault)) {
      throw new Error(`Set ${role === 'owner' ? 'OWNER' : 'DEV'}_PASSWORD (10+ characters, not the demo one) before the first production start.`);
    }
    await db.run('INSERT OR IGNORE INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)', name, email.toLowerCase(), hashPassword(envPw || devDefault), role);
  }

  if ((await db.get('SELECT COUNT(*) c FROM products')).c === 0) {
    const desc = 'Made from pure cow milk the traditional way — milk is set into curd, hand-churned (bilona) into makkhan and slow-cooked on a low flame until it turns golden and danedar. Rich aroma, granular texture and nothing added. No preservatives, no colours, no shortcuts.';
    const sql = `INSERT OR IGNORE INTO products (slug, name, tagline, description, category, size_label, price, mrp, stock, image, badge, sort)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    const rows = [
      ['amrit-cow-ghee-500ml', 'Amrit Shuddh Desi Cow Ghee', 'Danedar texture, rich aroma', desc, 'Cow Ghee', '500 ml', 449, 499, 120, '/img/design/amrit-cow-ghee-1l.jpg', '', 5],
      ['amrit-cow-ghee-1l', 'Amrit Shuddh Desi Cow Ghee', 'Danedar texture, rich aroma', desc, 'Cow Ghee', '1 Litre', 849, 949, 150, '/img/design/amrit-cow-ghee-1l.jpg', '', 1],
      ['amrit-cow-ghee-5l', 'Amrit Shuddh Desi Cow Ghee — Family Tin', 'Best value for big families', desc, 'Cow Ghee', '5 Litre Tin', 3999, 4599, 40, '/img/design/amrit-cow-ghee-5l.jpg', '', 3],
      ['amrit-bilona-a2-ghee-500ml', 'Amrit Bilona A2 Gir Cow Ghee', 'Hand-churned from curd, small batch', 'Small-batch A2 ghee from desi Gir cows. Curd is churned with a wooden bilona at dawn and the makkhan is slow-cooked in brass vessels. Deep golden colour, nutty aroma — the way our grandmothers made it.', 'A2 Ghee', '500 ml', 1199, 1299, 60, '/img/design/amrit-bilona-a2-ghee-500ml.jpg', 'Bestseller', 2],
      ['amrit-buffalo-ghee-1l', 'Amrit Shuddh Buffalo Ghee', 'Creamy white, perfect for sweets', 'Pure buffalo milk ghee with a mild flavour and creamy white grain. Ideal for mithai, halwa and festive cooking.', 'Buffalo Ghee', '1 Litre', 749, 829, 80, '/img/design/amrit-buffalo-ghee-1l.jpg', '', 4],
      ['amrit-cow-ghee-200ml', 'Amrit Shuddh Desi Cow Ghee — Trial Pack', 'Try before you stock up', desc, 'Cow Ghee', '200 ml', 199, 229, 200, '/img/design/amrit-cow-ghee-1l.jpg', 'Trial', 6],
    ];
    await client.batch(rows.map((args) => ({ sql, args })), 'write');
    await db.run("INSERT OR IGNORE INTO coupons (code, type, value, min_order) VALUES ('WELCOME10', 'percent', 10, 499), ('AMRIT100', 'flat', 100, 1499)");
  }
  // welcome offer advertised on the home page
  await db.run("INSERT OR IGNORE INTO coupons (code, type, value, min_order, first_order_only) VALUES ('AMRIT150', 'flat', 150, 999, 1)");
}

// ---------- token secret: APP_SECRET env, else kept in the database so every server copy shares it ----------
let SECRET = null;
async function loadSecret() {
  if (process.env.APP_SECRET) return process.env.APP_SECRET;
  const row = await db.get("SELECT value FROM settings WHERE key = 'app_secret'");
  if (row?.value) return row.value;
  const file = path.join(DATA_DIR, '.secret'); // older local installs kept it in a file — reuse it so logins stay valid
  let s = null; try { s = fs.readFileSync(file, 'utf8').trim(); } catch { /* none */ }
  await db.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('app_secret', ?)", s || crypto.randomBytes(32).toString('hex'));
  return (await db.get("SELECT value FROM settings WHERE key = 'app_secret'")).value;
}
const getSecret = () => SECRET;

// ---------- store-settings.json: public store details kept in the repo ----------
// Applied once each time the file changes, so the owner can still edit them later in Owner → Store Settings.
// Only public details are allowed here — never payment keys or passwords (the repo is public).
const FILE_SETTING_KEYS = ['store_name', 'tagline', 'announcement', 'support_phone', 'support_email', 'support_hours', 'fssai_no',
  'legal_name', 'business_address', 'gstin', 'jurisdiction_city', 'return_window_hours', 'delivery_fee', 'free_delivery_above',
  'cod_enabled', 'cod_fee', 'serviceable_pincodes', 'delivery_days', 'site_url'];
async function applyStoreSettingsFile() {
  let values;
  try { values = require('./store-settings.json'); } catch { return; } // no file = nothing to apply
  const stamp = crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 16);
  const done = await db.get("SELECT value FROM settings WHERE key = 'store_settings_applied'");
  if (done?.value === stamp) return;
  for (const [k, v] of Object.entries(values)) if (FILE_SETTING_KEYS.includes(k)) await setSetting(k, v);
  await setSetting('store_settings_applied', stamp);
}

// ---------- start-up: create tables, defaults, staff + sample data (once per server start) ----------
let readyPromise = null;
function ready() {
  readyPromise ||= (async () => {
    if (!REMOTE_URL) {
      await client.execute('PRAGMA busy_timeout = 5000').catch(() => {}); // wait for another writer instead of failing
      await client.execute('PRAGMA journal_mode = WAL').catch(() => {});
    }
    await client.execute('PRAGMA foreign_keys = ON').catch(() => {});
    await client.executeMultiple(SCHEMA);
    // migrations
    // (several serverless copies can start at once, so another one may have just added the column)
    if (!(await db.get("SELECT 1 FROM pragma_table_info('coupons') WHERE name = 'first_order_only'"))) {
      try { await db.exec('ALTER TABLE coupons ADD COLUMN first_order_only INTEGER NOT NULL DEFAULT 0'); }
      catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
    }
    if (!(await db.get("SELECT 1 FROM pragma_table_info('password_resets') WHERE name = 'attempts'"))) {
      try { await db.exec('ALTER TABLE password_resets ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0'); }
      catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
    }
    await client.batch(Object.entries(DEFAULT_SETTINGS).map(([k, v]) => ({ sql: 'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', args: [k, v] })), 'write');
    await seed();
    await applyStoreSettingsFile();
    SECRET = await loadSecret();
  })().catch((e) => { readyPromise = null; throw e; });
  return readyPromise;
}

// request / error log for the developer dashboard — never blocks or breaks a request
function log(level, fields = {}) {
  db.run('INSERT INTO logs (level, method, path, status, ms, user_id, ip, msg) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    level, fields.method ?? null, fields.path ?? null, fields.status ?? null, fields.ms ?? null,
    fields.user_id ?? null, fields.ip ?? null, fields.msg ?? null).catch(() => {});
  // keep the log table bounded (checked now and then instead of a timer, which serverless hosts don't run)
  if (Math.random() < 0.02) db.run('DELETE FROM logs WHERE id < (SELECT MAX(id) - 5000 FROM logs)').catch(() => {});
}

module.exports = { db, client, ready, getSecret, DATA_DIR, DB_PATH, hashPassword, verifyPassword, getSettings, setSetting, log };
