try { process.loadEnvFile(); } catch { /* .env is optional */ }

const express = require('express');
const nodemailer = require('nodemailer');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { db, DATA_DIR, DB_PATH, hashPassword, verifyPassword, getSettings, setSetting, log } = require('./db');

const app = express();
if (process.env.TRUST_PROXY) app.set('trust proxy', 1); // set when running behind Nginx / a hosting proxy
const PORT = process.env.PORT || 3000;
// 127.0.0.1 = only this computer can open the site (safe for development).
// On a hosting server set HOST=0.0.0.0 (or NODE_ENV=production) so the internet / reverse proxy can reach it.
const HOST = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
const STARTED_AT = Date.now();

// ---------- token secret ----------
const SECRET_FILE = path.join(DATA_DIR, '.secret');
const SECRET = process.env.APP_SECRET || (fs.existsSync(SECRET_FILE)
  ? fs.readFileSync(SECRET_FILE, 'utf8')
  : (() => { const s = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(SECRET_FILE, s, { mode: 0o600 }); return s; })());

const b64 = (s) => Buffer.from(s).toString('base64url');
// short fingerprint of the password hash: tokens issued before a password change stop working
const pwVersion = (u) => crypto.createHash('sha256').update(String(u.password_hash)).digest('hex').slice(0, 12);
function signToken(user) {
  const payload = b64(JSON.stringify({ id: user.id, role: user.role, pv: pwVersion(user), exp: Date.now() + 7 * 864e5 }));
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function readToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expect = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
  return data.exp > Date.now() ? data : null;
}

// ---------- helpers ----------
const tx = (fn) => { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const publicUser = (u) => u && ({ id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role, created_at: u.created_at });
const STATUSES = ['pending_payment', 'placed', 'confirmed', 'packed', 'shipped', 'out_for_delivery', 'delivered', 'cancelled'];
const STATUS_LABEL = { pending_payment: 'Awaiting payment', placed: 'Order placed', confirmed: 'Confirmed', packed: 'Packed', shipped: 'Shipped', out_for_delivery: 'Out for delivery', delivered: 'Delivered', cancelled: 'Cancelled' };

function razorpayReady(s) { return Boolean(s.razorpay_key_id && s.razorpay_key_secret); }
function emailReady(s) { return Boolean(s.smtp_host && s.smtp_user && s.smtp_pass); }
async function sendMail({ to, subject, text, html }) {
  const s = getSettings();
  if (!emailReady(s)) throw new HttpError(503, 'Email is not set up yet');
  const port = Number(s.smtp_port) || 587;
  const transport = nodemailer.createTransport({
    host: s.smtp_host, port, secure: port === 465,
    auth: { user: s.smtp_user, pass: s.smtp_pass },
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 20000,
  });
  return transport.sendMail({ from: s.mail_from || `${s.store_name} <${s.smtp_user}>`, to, subject, text, html });
}
// public address used in emailed links; never trust the Host header for this on a live site
function siteUrl(req) {
  const s = getSettings();
  const configured = (process.env.SITE_URL || s.site_url || '').replace(/\/+$/, '');
  if (configured) return configured;
  const host = req.get('host') || '';
  return /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? `${req.protocol}://${host}` : null;
}

function isServiceable(pincode, s) {
  if (!/^\d{6}$/.test(String(pincode))) return false;
  const list = (s.serviceable_pincodes || '').split(',').map((x) => x.trim()).filter(Boolean);
  return list.length === 0 || list.some((p) => String(pincode).startsWith(p));
}

function priceCart(items, couponCode, paymentMethod, user) {
  const s = getSettings();
  if (!Array.isArray(items) || items.length === 0) throw new HttpError(400, 'Your cart is empty');
  const lines = [];
  for (const it of items) {
    const qty = Math.floor(Number(it.qty));
    if (!(qty >= 1 && qty <= 50)) throw new HttpError(400, 'Invalid quantity');
    const p = db.prepare('SELECT * FROM products WHERE id = ? AND active = 1').get(Number(it.id));
    if (!p) throw new HttpError(400, 'A product in your cart is no longer available');
    if (p.stock < qty) throw new HttpError(400, `Only ${p.stock} left of ${p.name} (${p.size_label})`);
    lines.push({ id: p.id, name: p.name, size: p.size_label, price: p.price, qty, image: p.image, line_total: p.price * qty });
  }
  const subtotal = lines.reduce((a, l) => a + l.line_total, 0);
  let discount = 0, coupon = null;
  if (couponCode) {
    const c = db.prepare('SELECT * FROM coupons WHERE code = ? AND active = 1').get(String(couponCode).trim().toUpperCase());
    if (!c) throw new HttpError(400, 'Invalid coupon code');
    if (c.expires_at && new Date(c.expires_at) < new Date()) throw new HttpError(400, 'This coupon has expired');
    if (subtotal < c.min_order) throw new HttpError(400, `Coupon needs a minimum order of ₹${c.min_order}`);
    if (c.first_order_only && user && db.prepare("SELECT 1 FROM orders WHERE user_id = ? AND status NOT IN ('pending_payment','cancelled')").get(user.id)) {
      throw new HttpError(400, 'This coupon is only valid on your first order');
    }
    discount = c.type === 'percent' ? Math.round(subtotal * c.value / 100) : Math.min(c.value, subtotal);
    coupon = c.code;
  }
  const afterDiscount = subtotal - discount;
  let delivery_fee = afterDiscount >= Number(s.free_delivery_above) ? 0 : Number(s.delivery_fee);
  if (paymentMethod === 'cod') delivery_fee += Number(s.cod_fee || 0);
  return { lines, subtotal, discount, coupon, delivery_fee, total: afterDiscount + delivery_fee };
}

function addEvent(orderId, status, note) {
  db.prepare('INSERT INTO order_events (order_id, status, note) VALUES (?, ?, ?)').run(orderId, status, note || null);
}
function reserveStock(order) {
  if (order.stock_reserved) return;
  for (const l of JSON.parse(order.items_json)) {
    const r = db.prepare('UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?').run(l.qty, l.id, l.qty);
    if (r.changes === 0) throw new HttpError(409, `${l.name} (${l.size}) just went out of stock`);
  }
  db.prepare('UPDATE orders SET stock_reserved = 1 WHERE id = ?').run(order.id);
}
function releaseStock(order) {
  if (!order.stock_reserved) return;
  for (const l of JSON.parse(order.items_json)) db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(l.qty, l.id);
  db.prepare('UPDATE orders SET stock_reserved = 0 WHERE id = ?').run(order.id);
}
function markPaid(order, paymentId, note) {
  tx(() => {
    const fresh = db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
    if (fresh.payment_status === 'paid') return;
    reserveStock(fresh);
    db.prepare("UPDATE orders SET payment_status = 'paid', razorpay_payment_id = COALESCE(?, razorpay_payment_id), status = 'placed', updated_at = datetime('now') WHERE id = ?")
      .run(paymentId || null, order.id);
    addEvent(order.id, 'placed', note || 'Payment received');
  });
}
function shapeOrder(o, withEvents) {
  if (!o) return null;
  const out = { ...o, items: JSON.parse(o.items_json), address: JSON.parse(o.address_json), status_label: STATUS_LABEL[o.status] };
  delete out.items_json; delete out.address_json;
  if (withEvents) out.events = db.prepare('SELECT status, note, created_at FROM order_events WHERE order_id = ? ORDER BY id').all(o.id);
  return out;
}

// ---------- middleware ----------
// Razorpay webhook needs the raw body for signature checks, so it is registered before express.json().
app.post('/api/webhooks/razorpay', express.raw({ type: '*/*' }), (req, res) => {
  const s = getSettings();
  if (!s.razorpay_webhook_secret) return res.status(400).json({ error: 'Webhook secret not configured' });
  const sig = req.get('x-razorpay-signature') || '';
  const expect = crypto.createHmac('sha256', s.razorpay_webhook_secret).update(req.body).digest('hex');
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) {
    log('warn', { path: req.path, msg: 'Webhook signature mismatch' });
    return res.status(400).json({ error: 'Bad signature' });
  }
  const evt = JSON.parse(req.body.toString());
  const pay = evt.payload?.payment?.entity;
  if (pay && (evt.event === 'payment.captured' || evt.event === 'order.paid')) {
    const o = db.prepare('SELECT * FROM orders WHERE razorpay_order_id = ?').get(pay.order_id);
    if (o) { try { markPaid(o, pay.id, 'Payment captured (webhook)'); } catch (e) { log('error', { path: req.path, msg: e.message }); } }
  }
  res.json({ ok: true });
});

app.use(express.json({ limit: '200kb' }));
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'SAMEORIGIN' });
  next();
});

app.use((req, res, next) => {
  const h = req.get('authorization') || '';
  const t = readToken(h.startsWith('Bearer ') ? h.slice(7) : null);
  if (t) {
    const u = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(t.id);
    if (u && t.pv === pwVersion(u)) req.user = u;
  }
  next();
});

// request log for the developer dashboard
app.use('/api', (req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    log(res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info', {
      method: req.method, path: req.originalUrl.slice(0, 200), status: res.statusCode, ms: Date.now() - start,
      user_id: req.user?.id, ip: req.ip, msg: res.locals.errorMessage,
    });
  });
  next();
});

const auth = (...roles) => (req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Please log in' });
  if (roles.length && !roles.includes(req.user.role)) return res.status(403).json({ error: 'Not allowed' });
  next();
};
const STAFF = ['owner', 'developer'];

// ---------- public ----------
app.get('/api/config', (req, res) => {
  const s = getSettings();
  res.json({
    store_name: s.store_name, tagline: s.tagline, announcement: s.announcement,
    support_phone: s.support_phone, support_email: s.support_email, fssai_no: s.fssai_no,
    delivery_fee: Number(s.delivery_fee), free_delivery_above: Number(s.free_delivery_above),
    cod_enabled: s.cod_enabled === '1', cod_fee: Number(s.cod_fee), delivery_days: s.delivery_days,
    razorpay_enabled: razorpayReady(s), demo_payments: !razorpayReady(s) && s.demo_payments === '1',
    maintenance_mode: s.maintenance_mode === '1',
    legal_name: s.legal_name, business_address: s.business_address, gstin: s.gstin,
    jurisdiction_city: s.jurisdiction_city, support_hours: s.support_hours, return_window_hours: Number(s.return_window_hours) || 48,
  });
});

app.get('/api/products', (req, res) => {
  res.json(db.prepare('SELECT id, slug, name, tagline, description, category, size_label, price, mrp, stock, image, badge FROM products WHERE active = 1 ORDER BY sort, id').all());
});
app.get('/api/products/:slug', (req, res) => {
  const p = db.prepare('SELECT id, slug, name, tagline, description, category, size_label, price, mrp, stock, image, badge FROM products WHERE slug = ? AND active = 1').get(req.params.slug);
  if (!p) return res.status(404).json({ error: 'Product not found' });
  const variants = db.prepare('SELECT id, slug, size_label, price, mrp, stock FROM products WHERE name LIKE ? AND active = 1 ORDER BY price')
    .all(p.name.split(' — ')[0] + '%');
  res.json({ ...p, variants });
});

app.get('/api/delivery/check/:pincode', (req, res) => {
  const s = getSettings();
  const ok = isServiceable(req.params.pincode, s);
  res.json({ ok, message: ok ? `Delivers in ${s.delivery_days} days` : 'Sorry, we do not deliver to this pincode yet' });
});

app.post('/api/coupons/validate', (req, res) => {
  try {
    const q = priceCart(req.body.items, req.body.code, req.body.payment_method, req.user);
    res.json({ ok: true, ...q });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
});

// ---------- auth ----------
const attempts = new Map();
function rateLimit(key) {
  const now = Date.now(), a = (attempts.get(key) || []).filter((t) => now - t < 15 * 60e3);
  a.push(now); attempts.set(key, a);
  if (a.length > 10) throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');
}

app.post('/api/auth/register', wrap((req, res) => {
  rateLimit('reg:' + req.ip);
  const { name, email, phone, password } = req.body || {};
  if (!name || !email || !password) throw new HttpError(400, 'Name, email and password are required');
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, 'Enter a valid email');
  if (String(password).length < 6) throw new HttpError(400, 'Password must be at least 6 characters');
  if (phone && !/^[6-9]\d{9}$/.test(String(phone).replace(/\D/g, '').slice(-10))) throw new HttpError(400, 'Enter a valid 10-digit mobile number');
  const e = String(email).trim().toLowerCase();
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(e)) throw new HttpError(409, 'An account with this email already exists');
  const r = db.prepare('INSERT INTO users (name, email, phone, password_hash) VALUES (?, ?, ?, ?)')
    .run(String(name).trim(), e, phone ? String(phone).replace(/\D/g, '').slice(-10) : null, hashPassword(String(password)));
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(r.lastInsertRowid);
  res.json({ token: signToken(u), user: publicUser(u) });
}));

app.post('/api/auth/login', wrap((req, res) => {
  const { email, password } = req.body || {};
  rateLimit('login:' + req.ip);
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').trim().toLowerCase());
  if (!u || !verifyPassword(String(password || ''), u.password_hash)) throw new HttpError(401, 'Wrong email or password');
  if (!u.active) throw new HttpError(403, 'This account has been disabled');
  // The demo staff passwords are printed in the README, so they only work on this computer itself.
  const fromInternet = Boolean(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'])
    || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  if (['owner', 'developer'].includes(u.role) && fromInternet && ['owner123', 'dev12345'].some((p) => verifyPassword(p, u.password_hash))) {
    throw new HttpError(403, 'This staff account still uses the demo password. Change it first on the store computer (http://localhost:3000 → Account → Password).');
  }
  attempts.delete('login:' + req.ip);
  res.json({ token: signToken(u), user: publicUser(u) });
}));

app.get('/api/auth/me', auth(), (req, res) => res.json(publicUser(req.user)));

const RESET_MINUTES = 30;
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
app.post('/api/auth/forgot', wrap(async (req, res) => {
  rateLimit('forgot:' + req.ip);
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, 'Enter a valid email');
  rateLimit('forgot:' + email);
  // same answer whether or not the account exists, so emails cannot be probed
  const reply = { ok: true, message: 'If an account exists for this email, we have sent a link to reset the password. Please check your inbox and spam folder.' };
  const s0 = getSettings();
  if (!emailReady(s0) || !siteUrl(req)) {
    // same answer for every email, so this still doesn't reveal which accounts exist
    log('error', { path: req.path, msg: 'Password reset requested but email / Site URL is not set up (Developer → Email & Site)' });
    const contact = [s0.support_phone, s0.support_email].filter(Boolean).join(' or ');
    throw new HttpError(400, `Password reset by email isn't available yet. Please contact us${contact ? ' at ' + contact : ''} to reset your password.`);
  }
  const u = db.prepare('SELECT * FROM users WHERE email = ? AND active = 1').get(email);
  if (!u) return res.json(reply);
  const base = siteUrl(req);
  if (!base) { log('error', { path: req.path, msg: 'Password reset skipped: set the Site URL in Developer → Email & Site' }); return res.json(reply); }
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('DELETE FROM password_resets WHERE user_id = ? OR expires_at < ?').run(u.id, Date.now());
  db.prepare('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha(token), u.id, Date.now() + RESET_MINUTES * 60e3);
  const link = `${base}/reset-password?token=${token}`;
  const s = getSettings();
  try {
    await sendMail({
      to: u.email, subject: `Reset your ${s.store_name} password`,
      text: `Namaste ${u.name},\n\nWe received a request to reset your password. Open this link within ${RESET_MINUTES} minutes to choose a new one:\n\n${link}\n\nIf you did not ask for this, you can ignore this email — your password will not change.\n\n— ${s.store_name}`,
      html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1c1c17">
        <h2 style="color:#00173b;font-family:Georgia,serif">${s.store_name.replace(/</g, '&lt;')}</h2>
        <p>Namaste ${u.name.replace(/</g, '&lt;')},</p><p>We received a request to reset your password. This link works for ${RESET_MINUTES} minutes:</p>
        <p><a href="${link}" style="display:inline-block;background:#00173b;color:#fff;padding:12px 22px;border-radius:6px;text-decoration:none;font-weight:bold">Choose a new password</a></p>
        <p style="font-size:13px;color:#44474f">If you did not ask for this, ignore this email — your password will not change.</p></div>`,
    });
  } catch (e) {
    log('error', { path: req.path, user_id: u.id, msg: 'Password reset email failed: ' + e.message });
  }
  res.json(reply);
}));

app.post('/api/auth/reset', wrap((req, res) => {
  rateLimit('reset:' + req.ip);
  const { token, password } = req.body || {};
  if (String(password || '').length < 6) throw new HttpError(400, 'Password must be at least 6 characters');
  const row = db.prepare('SELECT * FROM password_resets WHERE token_hash = ?').get(sha(String(token || '')));
  if (!row || row.used || row.expires_at < Date.now()) throw new HttpError(400, 'This reset link is invalid or has expired. Please request a new one.');
  const u = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(row.user_id);
  if (!u) throw new HttpError(400, 'This reset link is invalid or has expired. Please request a new one.');
  tx(() => {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(String(password)), u.id);
    db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(u.id);
  });
  log('info', { path: req.path, user_id: u.id, msg: 'Password reset via email link' });
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(u.id);
  res.json({ token: signToken(fresh), user: publicUser(fresh) });
}));

// ---------- customer ----------
app.put('/api/my/profile', auth(), wrap((req, res) => {
  const { name, phone } = req.body || {};
  if (!name) throw new HttpError(400, 'Name is required');
  db.prepare('UPDATE users SET name = ?, phone = ? WHERE id = ?').run(String(name).trim(), phone || null, req.user.id);
  res.json(publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id)));
}));
app.put('/api/my/password', auth(), wrap((req, res) => {
  const { current, next: nextPw } = req.body || {};
  if (!verifyPassword(String(current || ''), req.user.password_hash)) throw new HttpError(400, 'Current password is wrong');
  if (String(nextPw || '').length < 6) throw new HttpError(400, 'New password must be at least 6 characters');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(String(nextPw)), req.user.id);
  // other devices are signed out; this one gets a new token
  res.json({ ok: true, token: signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id)) });
}));

app.get('/api/my/addresses', auth(), (req, res) => {
  res.json(db.prepare('SELECT * FROM addresses WHERE user_id = ? ORDER BY is_default DESC, id DESC').all(req.user.id));
});
function validAddress(a) {
  const req = ['name', 'phone', 'line1', 'city', 'state', 'pincode'];
  for (const k of req) if (!a || !String(a[k] || '').trim()) throw new HttpError(400, `Address ${k === 'line1' ? 'line 1' : k} is required`);
  if (!/^\d{6}$/.test(a.pincode)) throw new HttpError(400, 'Pincode must be 6 digits');
  if (!/^[6-9]\d{9}$/.test(String(a.phone).replace(/\D/g, '').slice(-10))) throw new HttpError(400, 'Enter a valid 10-digit mobile number');
  return { name: a.name.trim(), phone: String(a.phone).replace(/\D/g, '').slice(-10), line1: a.line1.trim(), line2: (a.line2 || '').trim(), city: a.city.trim(), state: a.state.trim(), pincode: a.pincode };
}
app.post('/api/my/addresses', auth(), wrap((req, res) => {
  const a = validAddress(req.body);
  const first = !db.prepare('SELECT id FROM addresses WHERE user_id = ?').get(req.user.id);
  const r = db.prepare('INSERT INTO addresses (user_id, name, phone, line1, line2, city, state, pincode, is_default) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(req.user.id, a.name, a.phone, a.line1, a.line2, a.city, a.state, a.pincode, first || req.body.is_default ? 1 : 0);
  if (req.body.is_default && !first) db.prepare('UPDATE addresses SET is_default = (id = ?) WHERE user_id = ?').run(r.lastInsertRowid, req.user.id);
  res.json(db.prepare('SELECT * FROM addresses WHERE id = ?').get(r.lastInsertRowid));
}));
app.delete('/api/my/addresses/:id', auth(), (req, res) => {
  db.prepare('DELETE FROM addresses WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
  res.json({ ok: true });
});
app.put('/api/my/addresses/:id/default', auth(), (req, res) => {
  db.prepare('UPDATE addresses SET is_default = (id = ?) WHERE user_id = ?').run(Number(req.params.id), req.user.id);
  res.json({ ok: true });
});

app.post('/api/orders', auth(), wrap(async (req, res) => {
  const s = getSettings();
  if (s.maintenance_mode === '1' && !STAFF.includes(req.user.role)) throw new HttpError(503, 'The store is under maintenance. Please try again shortly.');
  const { items, coupon, payment_method } = req.body || {};
  const method = String(payment_method || '');
  if (method === 'cod' && s.cod_enabled !== '1') throw new HttpError(400, 'Cash on delivery is not available');
  if (method === 'razorpay' && !razorpayReady(s)) throw new HttpError(400, 'Online payment is not set up yet');
  if (method === 'demo' && (razorpayReady(s) || s.demo_payments !== '1')) throw new HttpError(400, 'Demo payment is disabled');
  if (!['cod', 'razorpay', 'demo'].includes(method)) throw new HttpError(400, 'Choose a payment method');
  const address = validAddress(req.body.address);
  if (!isServiceable(address.pincode, s)) throw new HttpError(400, 'Sorry, we do not deliver to this pincode yet');

  const q = priceCart(items, coupon, method, req.user);
  const orderNo = 'BD' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();

  const order = tx(() => {
    const r = db.prepare(`INSERT INTO orders (order_no, user_id, items_json, subtotal, discount, delivery_fee, total, coupon, payment_method, status, address_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(orderNo, req.user.id, JSON.stringify(q.lines), q.subtotal, q.discount, q.delivery_fee, q.total, q.coupon, method,
        method === 'cod' ? 'placed' : 'pending_payment', JSON.stringify(address));
    const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(r.lastInsertRowid);
    if (method === 'cod') { reserveStock(o); addEvent(o.id, 'placed', 'Cash on delivery order placed'); }
    else addEvent(o.id, 'pending_payment', 'Waiting for payment');
    return o;
  });

  let razorpay = null;
  if (method === 'razorpay') {
    const r = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from(`${s.razorpay_key_id}:${s.razorpay_key_secret}`).toString('base64') },
      body: JSON.stringify({ amount: order.total * 100, currency: 'INR', receipt: order.order_no }),
    });
    const data = await r.json();
    if (!r.ok) { log('error', { path: '/api/orders', msg: 'Razorpay: ' + JSON.stringify(data.error || data) }); throw new HttpError(502, 'Could not start payment. Please try again.'); }
    db.prepare('UPDATE orders SET razorpay_order_id = ? WHERE id = ?').run(data.id, order.id);
    razorpay = { key: s.razorpay_key_id, order_id: data.id, amount: data.amount, currency: 'INR', name: s.store_name };
  }
  res.json({ order: shapeOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id)), razorpay });
}));

app.post('/api/orders/:id/verify', auth(), wrap((req, res) => {
  const s = getSettings();
  const o = db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!o || !o.razorpay_order_id) throw new HttpError(404, 'Order not found');
  const { razorpay_payment_id, razorpay_signature } = req.body || {};
  const expect = crypto.createHmac('sha256', s.razorpay_key_secret).update(`${o.razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
  if (!razorpay_signature || razorpay_signature.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(razorpay_signature), Buffer.from(expect))) {
    db.prepare("UPDATE orders SET payment_status = 'failed' WHERE id = ?").run(o.id);
    throw new HttpError(400, 'Payment verification failed');
  }
  markPaid(o, razorpay_payment_id, 'Payment received online');
  res.json(shapeOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(o.id), true));
}));

app.post('/api/orders/:id/demo-pay', auth(), wrap((req, res) => {
  const s = getSettings();
  if (razorpayReady(s) || s.demo_payments !== '1') throw new HttpError(400, 'Demo payment is disabled');
  const o = db.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ? AND payment_method = 'demo'").get(req.params.id, req.user.id);
  if (!o) throw new HttpError(404, 'Order not found');
  markPaid(o, 'demo_' + crypto.randomBytes(6).toString('hex'), 'Test payment received (demo mode)');
  res.json(shapeOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(o.id), true));
}));

// retry payment for an online order that was left unpaid
app.post('/api/my/orders/:id/pay', auth(), wrap((req, res) => {
  const s = getSettings();
  const o = db.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ? AND status = 'pending_payment'").get(req.params.id, req.user.id);
  if (!o) throw new HttpError(404, 'No unpaid order found');
  if (o.payment_method === 'razorpay' && razorpayReady(s) && o.razorpay_order_id) {
    return res.json({ razorpay: { key: s.razorpay_key_id, order_id: o.razorpay_order_id, amount: o.total * 100, currency: 'INR', name: s.store_name }, order: shapeOrder(o) });
  }
  if (o.payment_method === 'demo') return res.json({ demo: true, order: shapeOrder(o) });
  throw new HttpError(400, 'This order cannot be paid any more. Please place a new order.');
}));

app.get('/api/my/orders', auth(), (req, res) => {
  res.json(db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC').all(req.user.id).map((o) => shapeOrder(o)));
});
app.get('/api/my/orders/:id', auth(), (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  res.json(shapeOrder(o, true));
});
app.post('/api/my/orders/:id/cancel', auth(), wrap((req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!o) throw new HttpError(404, 'Order not found');
  if (!['pending_payment', 'placed', 'confirmed'].includes(o.status)) throw new HttpError(400, 'This order is already packed and can no longer be cancelled');
  tx(() => {
    releaseStock(o);
    db.prepare("UPDATE orders SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?").run(o.id);
    addEvent(o.id, 'cancelled', o.payment_status === 'paid' ? 'Cancelled by customer — refund will be processed in 5-7 days' : 'Cancelled by customer');
  });
  res.json(shapeOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(o.id), true));
}));

// ---------- owner (owner + developer) ----------
app.get('/api/owner/stats', auth(...STAFF), (req, res) => {
  const real = "status != 'pending_payment' AND status != 'cancelled'";
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const days = db.prepare(`SELECT date(created_at) d, COUNT(*) orders, SUM(total) revenue FROM orders
    WHERE ${real} AND created_at >= date('now', '-29 days') GROUP BY d ORDER BY d`).all();
  res.json({
    revenue_total: one(`SELECT COALESCE(SUM(total),0) v FROM orders WHERE ${real}`).v,
    revenue_today: one(`SELECT COALESCE(SUM(total),0) v FROM orders WHERE ${real} AND date(created_at) = date('now')`).v,
    revenue_month: one(`SELECT COALESCE(SUM(total),0) v FROM orders WHERE ${real} AND created_at >= date('now','start of month')`).v,
    orders_total: one(`SELECT COUNT(*) v FROM orders WHERE ${real}`).v,
    orders_to_ship: one("SELECT COUNT(*) v FROM orders WHERE status IN ('placed','confirmed','packed')").v,
    orders_in_transit: one("SELECT COUNT(*) v FROM orders WHERE status IN ('shipped','out_for_delivery')").v,
    customers: one("SELECT COUNT(*) v FROM users WHERE role = 'customer'").v,
    low_stock: db.prepare('SELECT id, name, size_label, stock FROM products WHERE active = 1 AND stock < 20 ORDER BY stock').all(),
    top_products: db.prepare(`SELECT json_extract(j.value,'$.name') name, json_extract(j.value,'$.size') size, SUM(json_extract(j.value,'$.qty')) qty, SUM(json_extract(j.value,'$.line_total')) revenue
      FROM orders, json_each(orders.items_json) j WHERE ${real} GROUP BY name, size ORDER BY qty DESC LIMIT 5`).all(),
    days,
  });
});

app.get('/api/owner/orders', auth(...STAFF), (req, res) => {
  const { status, q } = req.query;
  let sql = 'SELECT o.*, u.name customer_name, u.email customer_email FROM orders o JOIN users u ON u.id = o.user_id WHERE 1=1';
  const args = [];
  if (status && status !== 'all') { sql += ' AND o.status = ?'; args.push(status); }
  if (q) { sql += ' AND (o.order_no LIKE ? OR u.name LIKE ? OR u.email LIKE ? OR o.address_json LIKE ?)'; args.push(...Array(4).fill(`%${q}%`)); }
  sql += ' ORDER BY o.id DESC LIMIT 500';
  res.json(db.prepare(sql).all(...args).map((o) => ({ ...shapeOrder(o), customer_name: o.customer_name, customer_email: o.customer_email })));
});
app.get('/api/owner/orders/:id', auth(...STAFF), (req, res) => {
  const o = db.prepare('SELECT o.*, u.name customer_name, u.email customer_email, u.phone customer_phone FROM orders o JOIN users u ON u.id = o.user_id WHERE o.id = ?').get(req.params.id);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  res.json({ ...shapeOrder(o, true), customer_name: o.customer_name, customer_email: o.customer_email, customer_phone: o.customer_phone });
});
app.put('/api/owner/orders/:id', auth(...STAFF), wrap((req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!o) throw new HttpError(404, 'Order not found');
  const { status, courier, tracking_no, expected_delivery, note, payment_status } = req.body || {};
  tx(() => {
    if (status && status !== o.status) {
      if (!STATUSES.includes(status) || status === 'pending_payment') throw new HttpError(400, 'Invalid status');
      if (o.status === 'pending_payment' && status !== 'cancelled') throw new HttpError(400, 'This order has not been paid yet');
      if (status === 'cancelled') releaseStock(o);
      else if (o.status === 'cancelled') reserveStock(db.prepare('SELECT * FROM orders WHERE id = ?').get(o.id));
      db.prepare("UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, o.id);
      if (status === 'delivered' && o.payment_method === 'cod') db.prepare("UPDATE orders SET payment_status = 'paid' WHERE id = ?").run(o.id);
      addEvent(o.id, status, note || (status === 'shipped' && (courier || tracking_no) ? `Shipped via ${courier || o.courier || 'courier'}${tracking_no ? ' · AWB ' + tracking_no : ''}` : null));
    } else if (note) addEvent(o.id, o.status, note);
    if (payment_status && ['pending', 'paid', 'failed', 'refunded'].includes(payment_status)) db.prepare('UPDATE orders SET payment_status = ? WHERE id = ?').run(payment_status, o.id);
    db.prepare("UPDATE orders SET courier = COALESCE(?, courier), tracking_no = COALESCE(?, tracking_no), expected_delivery = COALESCE(?, expected_delivery), updated_at = datetime('now') WHERE id = ?")
      .run(courier ?? null, tracking_no ?? null, expected_delivery ?? null, o.id);
  });
  res.json(shapeOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(o.id), true));
}));

app.get('/api/owner/products', auth(...STAFF), (req, res) => res.json(db.prepare('SELECT * FROM products ORDER BY sort, id').all()));
function productFields(b) {
  const f = {
    name: String(b.name || '').trim(), slug: String(b.slug || b.name + '-' + (b.size_label || '')).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
    tagline: b.tagline || '', description: b.description || '', category: b.category || '', size_label: b.size_label || '',
    price: Math.round(Number(b.price)), mrp: b.mrp ? Math.round(Number(b.mrp)) : null, stock: Math.max(0, Math.round(Number(b.stock) || 0)),
    image: b.image || '/img/jar.svg', badge: b.badge || '', active: b.active === false || b.active === 0 ? 0 : 1, sort: Number(b.sort) || 0,
  };
  if (!f.name || !(f.price > 0)) throw new HttpError(400, 'Name and a price above 0 are required');
  return f;
}
app.post('/api/owner/products', auth(...STAFF), wrap((req, res) => {
  const f = productFields(req.body || {});
  if (db.prepare('SELECT id FROM products WHERE slug = ?').get(f.slug)) throw new HttpError(409, 'A product with this URL slug already exists');
  const r = db.prepare('INSERT INTO products (name, slug, tagline, description, category, size_label, price, mrp, stock, image, badge, active, sort) VALUES (:name, :slug, :tagline, :description, :category, :size_label, :price, :mrp, :stock, :image, :badge, :active, :sort)').run(f);
  res.json(db.prepare('SELECT * FROM products WHERE id = ?').get(r.lastInsertRowid));
}));
app.put('/api/owner/products/:id', auth(...STAFF), wrap((req, res) => {
  const f = productFields(req.body || {});
  if (db.prepare('SELECT id FROM products WHERE slug = ? AND id != ?').get(f.slug, Number(req.params.id))) throw new HttpError(409, 'Another product already uses this URL slug');
  db.prepare('UPDATE products SET name=:name, slug=:slug, tagline=:tagline, description=:description, category=:category, size_label=:size_label, price=:price, mrp=:mrp, stock=:stock, image=:image, badge=:badge, active=:active, sort=:sort WHERE id=:id')
    .run({ ...f, id: Number(req.params.id) });
  res.json(db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id));
}));
app.delete('/api/owner/products/:id', auth(...STAFF), (req, res) => {
  // soft delete: old orders keep referring to it
  db.prepare('UPDATE products SET active = 0 WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

app.get('/api/owner/customers', auth(...STAFF), (req, res) => {
  res.json(db.prepare(`SELECT u.id, u.name, u.email, u.phone, u.created_at,
      COUNT(o.id) orders, COALESCE(SUM(CASE WHEN o.status NOT IN ('pending_payment','cancelled') THEN o.total END),0) spent, MAX(o.created_at) last_order
    FROM users u LEFT JOIN orders o ON o.user_id = u.id WHERE u.role = 'customer' GROUP BY u.id ORDER BY spent DESC`).all());
});

app.get('/api/owner/coupons', auth(...STAFF), (req, res) => res.json(db.prepare('SELECT * FROM coupons ORDER BY code').all()));
app.post('/api/owner/coupons', auth(...STAFF), wrap((req, res) => {
  const { code, type, value, min_order, active, expires_at, first_order_only } = req.body || {};
  const c = String(code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{3,20}$/.test(c)) throw new HttpError(400, 'Code must be 3-20 letters/numbers');
  if (!['percent', 'flat'].includes(type) || !(Number(value) > 0)) throw new HttpError(400, 'Invalid discount');
  if (type === 'percent' && Number(value) > 90) throw new HttpError(400, 'Percent discount cannot exceed 90%');
  const firstOnly = first_order_only === true || first_order_only === 1 || first_order_only === 'on' ? 1 : 0;
  db.prepare(`INSERT INTO coupons (code, type, value, min_order, active, expires_at, first_order_only) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET type=excluded.type, value=excluded.value, min_order=excluded.min_order, active=excluded.active, expires_at=excluded.expires_at, first_order_only=excluded.first_order_only`)
    .run(c, type, Math.round(Number(value)), Math.round(Number(min_order) || 0), active === false || active === 0 ? 0 : 1, expires_at || null, firstOnly);
  res.json({ ok: true });
}));
app.delete('/api/owner/coupons/:code', auth(...STAFF), (req, res) => {
  db.prepare('DELETE FROM coupons WHERE code = ?').run(req.params.code);
  res.json({ ok: true });
});

const OWNER_KEYS = ['store_name', 'tagline', 'announcement', 'support_phone', 'support_email', 'fssai_no', 'delivery_fee', 'free_delivery_above', 'cod_enabled', 'cod_fee', 'serviceable_pincodes', 'delivery_days',
  'legal_name', 'business_address', 'gstin', 'jurisdiction_city', 'support_hours', 'return_window_hours'];
const DEV_KEYS = ['razorpay_key_id', 'razorpay_key_secret', 'razorpay_webhook_secret', 'demo_payments', 'maintenance_mode',
  'site_url', 'smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass', 'mail_from'];
const SECRET_KEYS = ['razorpay_key_secret', 'razorpay_webhook_secret', 'smtp_pass'];

app.get('/api/owner/settings', auth(...STAFF), (req, res) => {
  const s = getSettings(); res.json(Object.fromEntries(OWNER_KEYS.map((k) => [k, s[k]])));
});
app.put('/api/owner/settings', auth(...STAFF), (req, res) => {
  for (const k of OWNER_KEYS) if (k in (req.body || {})) setSetting(k, req.body[k]);
  log('info', { path: '/api/owner/settings', user_id: req.user.id, msg: 'Store settings changed: ' + Object.keys(req.body || {}).join(', ') });
  res.json({ ok: true });
});

// ---------- developer ----------
app.get('/api/dev/health', auth('developer'), (req, res) => {
  const one = (sql) => db.prepare(sql).get();
  const s = getSettings();
  const mem = process.memoryUsage();
  let dbSize = 0; try { dbSize = fs.statSync(DB_PATH).size + (fs.existsSync(DB_PATH + '-wal') ? fs.statSync(DB_PATH + '-wal').size : 0); } catch {}
  res.json({
    status: 'ok', node: process.version, platform: `${os.type()} ${os.release()}`, uptime_s: Math.round((Date.now() - STARTED_AT) / 1000),
    memory_mb: Math.round(mem.rss / 1048576), heap_mb: Math.round(mem.heapUsed / 1048576), load: os.loadavg().map((x) => x.toFixed(2)),
    db_size_kb: Math.round(dbSize / 1024),
    counts: {
      users: one('SELECT COUNT(*) c FROM users').c, products: one('SELECT COUNT(*) c FROM products').c,
      orders: one('SELECT COUNT(*) c FROM orders').c, logs: one('SELECT COUNT(*) c FROM logs').c,
    },
    requests_1h: one("SELECT COUNT(*) c FROM logs WHERE created_at >= datetime('now','-1 hour') AND method IS NOT NULL").c,
    errors_24h: one("SELECT COUNT(*) c FROM logs WHERE level = 'error' AND created_at >= datetime('now','-1 day')").c,
    avg_ms_1h: Math.round(one("SELECT AVG(ms) v FROM logs WHERE created_at >= datetime('now','-1 hour') AND ms IS NOT NULL").v || 0),
    payments: { razorpay: razorpayReady(s) ? (s.razorpay_key_id.startsWith('rzp_live') ? 'live' : 'test') : 'not configured', webhook: Boolean(s.razorpay_webhook_secret), demo: s.demo_payments === '1' },
    email: emailReady(s) ? s.smtp_host : 'not configured',
    site_url: process.env.SITE_URL || s.site_url || '',
    maintenance_mode: s.maintenance_mode === '1',
    env_overrides: ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET', 'APP_SECRET', 'SITE_URL', 'TRUST_PROXY'].filter((k) => process.env[k]),
  });
});
app.get('/api/dev/settings', auth('developer'), (req, res) => {
  const s = getSettings();
  res.json(Object.fromEntries(DEV_KEYS.map((k) => [k, SECRET_KEYS.includes(k) ? (s[k] ? '••••' + s[k].slice(-4) : '') : s[k]])));
});
app.put('/api/dev/settings', auth('developer'), (req, res) => {
  const b = req.body || {};
  if (b.site_url && !/^https?:\/\/[^\s/]+\/?$/.test(String(b.site_url).trim())) return res.status(400).json({ error: 'Site URL must look like https://yourdomain.in' });
  if (b.smtp_port && !/^\d{2,5}$/.test(String(b.smtp_port))) return res.status(400).json({ error: 'SMTP port must be a number' });
  for (const k of DEV_KEYS) {
    if (!(k in (req.body || {}))) continue;
    if (SECRET_KEYS.includes(k) && String(req.body[k]).startsWith('••••')) continue; // unchanged masked value
    setSetting(k, String(req.body[k]).trim());
  }
  log('info', { path: '/api/dev/settings', user_id: req.user.id, msg: 'Developer settings changed: ' + Object.keys(req.body || {}).join(', ') });
  res.json({ ok: true });
});
app.post('/api/dev/test-email', auth('developer'), wrap(async (req, res) => {
  const to = String(req.body?.to || req.user.email).trim();
  try { await sendMail({ to, subject: 'Test email from your store', text: 'Email sending works. Password reset emails will be delivered.' }); }
  catch (e) { log('error', { path: req.path, msg: 'Test email failed: ' + e.message }); throw new HttpError(502, 'Could not send: ' + e.message); }
  res.json({ ok: true });
}));

app.get('/api/dev/users', auth('developer'), (req, res) => {
  res.json(db.prepare('SELECT id, name, email, phone, role, active, created_at FROM users ORDER BY id').all());
});
app.put('/api/dev/users/:id', auth('developer'), wrap((req, res) => {
  const { role, active } = req.body || {};
  const id = Number(req.params.id);
  if (id === req.user.id && (role && role !== 'developer' || active === false)) throw new HttpError(400, 'You cannot demote or disable your own account');
  if (role) { if (!['customer', 'owner', 'developer'].includes(role)) throw new HttpError(400, 'Invalid role'); db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id); }
  if (typeof active === 'boolean') db.prepare('UPDATE users SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
  if (req.body.password) {
    if (String(req.body.password).length < 6) throw new HttpError(400, 'Password must be at least 6 characters');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(String(req.body.password)), id);
  }
  log('info', { path: req.path, user_id: req.user.id, msg: `User ${id} updated: ${Object.keys(req.body || {}).filter((k) => k !== 'password').join(', ')}${req.body.password ? ', password' : ''}` });
  res.json({ ok: true });
}));
app.get('/api/dev/logs', auth('developer'), (req, res) => {
  const { level, q } = req.query;
  let sql = 'SELECT * FROM logs WHERE 1=1'; const a = [];
  if (level && level !== 'all') { sql += ' AND level = ?'; a.push(level); }
  if (q) { sql += ' AND (path LIKE ? OR msg LIKE ?)'; a.push(`%${q}%`, `%${q}%`); }
  res.json(db.prepare(sql + ' ORDER BY id DESC LIMIT 300').all(...a));
});
app.delete('/api/dev/logs', auth('developer'), (req, res) => { db.prepare('DELETE FROM logs').run(); res.json({ ok: true }); });
app.get('/api/dev/backup', auth('developer'), (req, res) => {
  const file = path.join(os.tmpdir(), `bajrang-backup-${Date.now()}.db`);
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  res.download(file, `bajrang-dairy-backup-${new Date().toISOString().slice(0, 10)}.db`, () => fs.unlink(file, () => {}));
});

// ---------- static + errors ----------
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
app.use((err, req, res, next) => {
  const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
  if (status >= 500) console.error(err);
  res.locals.errorMessage = status >= 500 ? (err.stack || err.message).slice(0, 1000) : err.message;
  res.status(status).json({ error: status >= 500 ? 'Something went wrong. Please try again.' : err.message });
});

app.listen(PORT, HOST, () => console.log(`Bajrang Dairy store running at http://localhost:${PORT}` + (HOST === '127.0.0.1' ? ' (this computer only)' : ` (listening on ${HOST})`)));
