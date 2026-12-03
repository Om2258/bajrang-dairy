try { process.loadEnvFile(); } catch { /* .env is optional */ }

const express = require('express');
const nodemailer = require('nodemailer');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { db, ready, getSecret, DB_PATH, hashPassword, verifyPassword, getSettings, setSetting, log } = require('./db');

const app = express();
// behind Vercel / Render / Cloudflare / Nginx: use the visitor's real IP (rate limits, logs)
// number of proxies in front of the app (Render behind the Vercel /api rewrite = 2), so req.ip is the customer's IP
if (process.env.TRUST_PROXY || process.env.VERCEL) app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);
const PORT = process.env.PORT || 3000;
// 127.0.0.1 = only this computer can open the site (safe for development).
// On a hosting server set HOST=0.0.0.0 (or NODE_ENV=production) so the internet / reverse proxy can reach it.
const HOST = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
const STARTED_AT = Date.now();

// ---------- tokens ----------
const b64 = (s) => Buffer.from(s).toString('base64url');
// short fingerprint of the password hash: tokens issued before a password change stop working
const pwVersion = (u) => crypto.createHash('sha256').update(String(u.password_hash)).digest('hex').slice(0, 12);
function signToken(user) {
  const payload = b64(JSON.stringify({ id: user.id, role: user.role, pv: pwVersion(user), exp: Date.now() + 7 * 864e5 }));
  const sig = crypto.createHmac('sha256', getSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function readToken(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expect = crypto.createHmac('sha256', getSecret()).update(payload).digest('base64url');
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try { const data = JSON.parse(Buffer.from(payload, 'base64url').toString()); return data.exp > Date.now() ? data : null; } catch { return null; }
}

// ---------- helpers ----------
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const publicUser = (u) => u && ({ id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role, created_at: u.created_at });
const STATUSES = ['pending_payment', 'placed', 'confirmed', 'packed', 'shipped', 'out_for_delivery', 'delivered', 'cancelled'];
const STATUS_LABEL = { pending_payment: 'Awaiting payment', placed: 'Order placed', confirmed: 'Confirmed', packed: 'Packed', shipped: 'Shipped', out_for_delivery: 'Out for delivery', delivered: 'Delivered', cancelled: 'Cancelled' };
const getOrder = (id) => db.get('SELECT * FROM orders WHERE id = ?', id);
const getUser = (id) => db.get('SELECT * FROM users WHERE id = ?', id);

function razorpayReady(s) { return Boolean(s.razorpay_key_id && s.razorpay_key_secret); }
function emailReady(s) { return Boolean(s.smtp_host && s.smtp_user && s.smtp_pass); }
async function sendMail({ to, subject, text, html }) {
  const s = await getSettings();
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
function isServiceable(pincode, s) {
  if (!/^\d{6}$/.test(String(pincode))) return false;
  const list = (s.serviceable_pincodes || '').split(',').map((x) => x.trim()).filter(Boolean);
  return list.length === 0 || list.some((p) => String(pincode).startsWith(p));
}

async function priceCart(items, couponCode, paymentMethod, user) {
  const s = await getSettings();
  if (!Array.isArray(items) || items.length === 0) throw new HttpError(400, 'Your cart is empty');
  const lines = [];
  for (const it of items) {
    const qty = Math.floor(Number(it.qty));
    if (!(qty >= 1 && qty <= 50)) throw new HttpError(400, 'Invalid quantity');
    const p = await db.get('SELECT * FROM products WHERE id = ? AND active = 1', Number(it.id));
    if (!p) throw new HttpError(400, 'A product in your cart is no longer available');
    if (p.stock < qty) throw new HttpError(400, `Only ${p.stock} left of ${p.name} (${p.size_label})`);
    lines.push({ id: p.id, name: p.name, size: p.size_label, price: p.price, qty, image: p.image, line_total: p.price * qty });
  }
  const subtotal = lines.reduce((a, l) => a + l.line_total, 0);
  let discount = 0, coupon = null;
  if (couponCode) {
    const c = await db.get('SELECT * FROM coupons WHERE code = ? AND active = 1', String(couponCode).trim().toUpperCase());
    if (!c) throw new HttpError(400, 'Invalid coupon code');
    if (c.expires_at && new Date(c.expires_at) < new Date()) throw new HttpError(400, 'This coupon has expired');
    if (subtotal < c.min_order) throw new HttpError(400, `Coupon needs a minimum order of ₹${c.min_order}`);
    if (c.first_order_only && user && await db.get("SELECT 1 FROM orders WHERE user_id = ? AND status NOT IN ('pending_payment','cancelled')", user.id)) {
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

// these take q = db or a transaction handle, so they can run inside db.tx()
function addEvent(q, orderId, status, note) {
  return q.run('INSERT INTO order_events (order_id, status, note) VALUES (?, ?, ?)', orderId, status, note || null);
}
async function reserveStock(q, order) {
  if (order.stock_reserved) return;
  for (const l of JSON.parse(order.items_json)) {
    const r = await q.run('UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?', l.qty, l.id, l.qty);
    if (r.changes === 0) throw new HttpError(409, `${l.name} (${l.size}) just went out of stock`);
  }
  await q.run('UPDATE orders SET stock_reserved = 1 WHERE id = ?', order.id);
}
async function releaseStock(q, order) {
  if (!order.stock_reserved) return;
  for (const l of JSON.parse(order.items_json)) await q.run('UPDATE products SET stock = stock + ? WHERE id = ?', l.qty, l.id);
  await q.run('UPDATE orders SET stock_reserved = 0 WHERE id = ?', order.id);
}
function markPaid(order, paymentId, note) {
  return db.tx(async (q) => {
    const fresh = await q.get('SELECT * FROM orders WHERE id = ?', order.id);
    if (fresh.payment_status === 'paid') return;
    await reserveStock(q, fresh);
    await q.run("UPDATE orders SET payment_status = 'paid', razorpay_payment_id = COALESCE(?, razorpay_payment_id), status = 'placed', updated_at = datetime('now') WHERE id = ?",
      paymentId || null, order.id);
    await addEvent(q, order.id, 'placed', note || 'Payment received');
  });
}
async function shapeOrder(o, withEvents) {
  if (!o) return null;
  const out = { ...o, items: JSON.parse(o.items_json), address: JSON.parse(o.address_json), status_label: STATUS_LABEL[o.status] };
  delete out.items_json; delete out.address_json;
  if (withEvents) out.events = await db.all('SELECT status, note, created_at FROM order_events WHERE order_id = ? ORDER BY id', o.id);
  return out;
}

// ---------- middleware ----------
// tables + settings are ready before any request is handled (one start-up per server / serverless instance)
app.use((req, res, next) => { ready().then(() => next(), next); });

// Razorpay webhook needs the raw body for signature checks, so it is registered before express.json().
app.post('/api/webhooks/razorpay', express.raw({ type: '*/*' }), wrap(async (req, res) => {
  const s = await getSettings();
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
    const o = await db.get('SELECT * FROM orders WHERE razorpay_order_id = ?', pay.order_id);
    if (o) { try { await markPaid(o, pay.id, 'Payment captured (webhook)'); } catch (e) { log('error', { path: req.path, msg: e.message }); } }
  }
  res.json({ ok: true });
}));

app.use(express.json({ limit: '200kb' }));
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'SAMEORIGIN' });
  next();
});

app.use(wrap(async (req, res, next) => {
  const h = req.get('authorization') || '';
  const t = readToken(h.startsWith('Bearer ') ? h.slice(7) : null);
  if (t) {
    const u = await db.get('SELECT * FROM users WHERE id = ? AND active = 1', t.id);
    if (u && t.pv === pwVersion(u)) req.user = u;
  }
  next();
}));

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
app.get('/api/config', wrap(async (req, res) => {
  const s = await getSettings();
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
}));

app.get('/api/products', wrap(async (req, res) => {
  res.json(await db.all('SELECT id, slug, name, tagline, description, category, size_label, price, mrp, stock, image, badge FROM products WHERE active = 1 ORDER BY sort, id'));
}));
app.get('/api/products/:slug', wrap(async (req, res) => {
  const p = await db.get('SELECT id, slug, name, tagline, description, category, size_label, price, mrp, stock, image, badge FROM products WHERE slug = ? AND active = 1', req.params.slug);
  if (!p) return res.status(404).json({ error: 'Product not found' });
  const variants = await db.all('SELECT id, slug, size_label, price, mrp, stock FROM products WHERE name LIKE ? AND active = 1 ORDER BY price', p.name.split(' — ')[0] + '%');
  res.json({ ...p, variants });
}));

app.get('/api/delivery/check/:pincode', wrap(async (req, res) => {
  const s = await getSettings();
  const ok = isServiceable(req.params.pincode, s);
  res.json({ ok, message: ok ? `Delivers in ${s.delivery_days} days` : 'Sorry, we do not deliver to this pincode yet' });
}));

app.post('/api/coupons/validate', wrap(async (req, res) => {
  try {
    const q = await priceCart(req.body.items, req.body.code, req.body.payment_method, req.user);
    res.json({ ok: true, ...q });
  } catch (e) { res.status(e.status || 400).json({ error: e.message }); }
}));

// ---------- auth ----------
const attempts = new Map();
function rateLimit(key) {
  const now = Date.now(), a = (attempts.get(key) || []).filter((t) => now - t < 15 * 60e3);
  a.push(now); attempts.set(key, a);
  if (a.length > 10) throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');
}

app.post('/api/auth/register', wrap(async (req, res) => {
  rateLimit('reg:' + req.ip);
  const { name, email, phone, password } = req.body || {};
  if (!name || !email || !password) throw new HttpError(400, 'Name, email and password are required');
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, 'Enter a valid email');
  if (String(password).length < 6) throw new HttpError(400, 'Password must be at least 6 characters');
  if (phone && !/^[6-9]\d{9}$/.test(String(phone).replace(/\D/g, '').slice(-10))) throw new HttpError(400, 'Enter a valid 10-digit mobile number');
  const e = String(email).trim().toLowerCase();
  if (await db.get('SELECT id FROM users WHERE email = ?', e)) throw new HttpError(409, 'An account with this email already exists');
  const r = await db.run('INSERT INTO users (name, email, phone, password_hash) VALUES (?, ?, ?, ?)',
    String(name).trim(), e, phone ? String(phone).replace(/\D/g, '').slice(-10) : null, hashPassword(String(password)));
  const u = await getUser(r.lastInsertRowid);
  res.json({ token: signToken(u), user: publicUser(u) });
}));

app.post('/api/auth/login', wrap(async (req, res) => {
  const { email, password } = req.body || {};
  rateLimit('login:' + req.ip);
  const u = await db.get('SELECT * FROM users WHERE email = ?', String(email || '').trim().toLowerCase());
  if (!u || !verifyPassword(String(password || ''), u.password_hash)) throw new HttpError(401, 'Wrong email or password');
  if (!u.active) throw new HttpError(403, 'This account has been disabled');
  // The demo staff passwords are printed in the README, so they only work on this computer itself.
  const fromInternet = Boolean(process.env.VERCEL || process.env.RENDER || req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'])
    || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  if (['owner', 'developer'].includes(u.role) && fromInternet && ['owner123', 'dev12345'].some((p) => verifyPassword(p, u.password_hash))) {
    throw new HttpError(403, 'This staff account still uses the demo password. Change it first on the store computer (http://localhost:3000 → Account → Password).');
  }
  attempts.delete('login:' + req.ip);
  res.json({ token: signToken(u), user: publicUser(u) });
}));

app.get('/api/auth/me', auth(), (req, res) => res.json(publicUser(req.user)));

const RESET_MINUTES = 30;       // old emailed links still work for this long
const OTP_MINUTES = 10;         // a 6-digit code emailed for "Forgot password"
const OTP_TRIES = 5;            // wrong codes allowed before a new one must be requested
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const otpHash = (userId, code) => sha(`otp:${userId}:${code}`);
app.post('/api/auth/forgot', wrap(async (req, res) => {
  rateLimit('forgot:' + req.ip);
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, 'Enter a valid email');
  rateLimit('forgot:' + email);
  // same answer whether or not the account exists, so emails cannot be probed
  const reply = { ok: true, message: 'If an account exists for this email, we have sent a 6-digit code to it. Please check your inbox and spam folder.' };
  const s = await getSettings();
  if (!emailReady(s)) {
    // same answer for every email, so this still doesn't reveal which accounts exist
    log('error', { path: req.path, msg: 'Password reset requested but email is not set up (Developer → Email)' });
    const contact = [s.support_phone, s.support_email].filter(Boolean).join(' or ');
    throw new HttpError(400, `Password reset by email isn't available yet. Please contact us${contact ? ' at ' + contact : ''} to reset your password.`);
  }
  const u = await db.get('SELECT * FROM users WHERE email = ? AND active = 1', email);
  if (!u) return res.json(reply);
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  await db.run('DELETE FROM password_resets WHERE user_id = ? OR expires_at < ?', u.id, Date.now());
  await db.run('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)', otpHash(u.id, code), u.id, Date.now() + OTP_MINUTES * 60e3);
  const store = s.store_name.replace(/</g, '&lt;');
  try {
    await sendMail({
      to: u.email, subject: `${code} is your ${s.store_name} password reset code`,
      text: `Namaste ${u.name},\n\nYour code to reset your password is: ${code}\n\nEnter it on the website within ${OTP_MINUTES} minutes. Do not share this code with anyone — our team will never ask for it.\n\nIf you did not ask for this, you can ignore this email — your password will not change.\n\n— ${s.store_name}`,
      html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1c1c17">
        <h2 style="color:#00173b;font-family:Georgia,serif">${store}</h2>
        <p>Namaste ${u.name.replace(/</g, '&lt;')},</p><p>Your code to reset your password is:</p>
        <p style="font-size:32px;font-weight:bold;letter-spacing:8px;color:#00173b;margin:18px 0">${code}</p>
        <p>Enter it on the website within ${OTP_MINUTES} minutes. Do not share this code with anyone — our team will never ask for it.</p>
        <p style="font-size:13px;color:#44474f">If you did not ask for this, ignore this email — your password will not change.</p></div>`,
    });
  } catch (e) {
    log('error', { path: req.path, user_id: u.id, msg: 'Password reset email failed: ' + e.message });
  }
  res.json(reply);
}));

const finishReset = async (u, password, how) => {
  await db.tx(async (q) => {
    await q.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(String(password)), u.id);
    await q.run('DELETE FROM password_resets WHERE user_id = ?', u.id);
  });
  log('info', { path: '/api/auth/reset', user_id: u.id, msg: 'Password reset via ' + how });
  const fresh = await getUser(u.id);
  return { token: signToken(fresh), user: publicUser(fresh) };
};
app.post('/api/auth/reset', wrap(async (req, res) => {
  rateLimit('reset:' + req.ip);
  const { token, email, code, password } = req.body || {};
  if (String(password || '').length < 6) throw new HttpError(400, 'Password must be at least 6 characters');

  if (token) { // a link from an email sent before the switch to codes
    const row = await db.get('SELECT * FROM password_resets WHERE token_hash = ?', sha(String(token)));
    if (!row || row.used || row.expires_at < Date.now()) throw new HttpError(400, 'This reset link is invalid or has expired. Please request a new one.');
    const u = await db.get('SELECT * FROM users WHERE id = ? AND active = 1', row.user_id);
    if (!u) throw new HttpError(400, 'This reset link is invalid or has expired. Please request a new one.');
    return res.json(await finishReset(u, password, 'email link'));
  }

  const e = String(email || '').trim().toLowerCase();
  const c = String(code || '').replace(/\D/g, '');
  if (c.length !== 6) throw new HttpError(400, 'Enter the 6-digit code from the email');
  rateLimit('reset:' + e);
  const expired = 'This code is wrong or has expired. Please request a new code.';
  const u = await db.get('SELECT * FROM users WHERE email = ? AND active = 1', e);
  const row = u && await db.get('SELECT * FROM password_resets WHERE user_id = ? AND used = 0 AND expires_at > ? ORDER BY expires_at DESC LIMIT 1', u.id, Date.now());
  if (!row) throw new HttpError(400, expired);
  if (row.token_hash !== otpHash(u.id, c)) {
    const tries = (row.attempts || 0) + 1;
    if (tries >= OTP_TRIES) {
      await db.run('DELETE FROM password_resets WHERE user_id = ?', u.id);
      throw new HttpError(400, 'Too many wrong codes. Please request a new code.');
    }
    await db.run('UPDATE password_resets SET attempts = ? WHERE token_hash = ?', tries, row.token_hash);
    throw new HttpError(400, `Wrong code. ${OTP_TRIES - tries} ${OTP_TRIES - tries === 1 ? 'try' : 'tries'} left.`);
  }
  res.json(await finishReset(u, password, 'email code'));
}));

// ---------- customer ----------
app.put('/api/my/profile', auth(), wrap(async (req, res) => {
  const { name, phone } = req.body || {};
  if (!name) throw new HttpError(400, 'Name is required');
  await db.run('UPDATE users SET name = ?, phone = ? WHERE id = ?', String(name).trim(), phone || null, req.user.id);
  res.json(publicUser(await getUser(req.user.id)));
}));
app.put('/api/my/password', auth(), wrap(async (req, res) => {
  const { current, next: nextPw } = req.body || {};
  if (!verifyPassword(String(current || ''), req.user.password_hash)) throw new HttpError(400, 'Current password is wrong');
  if (String(nextPw || '').length < 6) throw new HttpError(400, 'New password must be at least 6 characters');
  await db.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(String(nextPw)), req.user.id);
  // other devices are signed out; this one gets a new token
  res.json({ ok: true, token: signToken(await getUser(req.user.id)) });
}));

app.get('/api/my/addresses', auth(), wrap(async (req, res) => {
  res.json(await db.all('SELECT * FROM addresses WHERE user_id = ? ORDER BY is_default DESC, id DESC', req.user.id));
}));
function validAddress(a) {
  const req = ['name', 'phone', 'line1', 'city', 'state', 'pincode'];
  for (const k of req) if (!a || !String(a[k] || '').trim()) throw new HttpError(400, `Address ${k === 'line1' ? 'line 1' : k} is required`);
  if (!/^\d{6}$/.test(a.pincode)) throw new HttpError(400, 'Pincode must be 6 digits');
  if (!/^[6-9]\d{9}$/.test(String(a.phone).replace(/\D/g, '').slice(-10))) throw new HttpError(400, 'Enter a valid 10-digit mobile number');
  return { name: a.name.trim(), phone: String(a.phone).replace(/\D/g, '').slice(-10), line1: a.line1.trim(), line2: (a.line2 || '').trim(), city: a.city.trim(), state: a.state.trim(), pincode: a.pincode };
}
app.post('/api/my/addresses', auth(), wrap(async (req, res) => {
  const a = validAddress(req.body);
  const first = !(await db.get('SELECT id FROM addresses WHERE user_id = ?', req.user.id));
  const r = await db.run('INSERT INTO addresses (user_id, name, phone, line1, line2, city, state, pincode, is_default) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    req.user.id, a.name, a.phone, a.line1, a.line2, a.city, a.state, a.pincode, first || req.body.is_default ? 1 : 0);
  if (req.body.is_default && !first) await db.run('UPDATE addresses SET is_default = (id = ?) WHERE user_id = ?', r.lastInsertRowid, req.user.id);
  res.json(await db.get('SELECT * FROM addresses WHERE id = ?', r.lastInsertRowid));
}));
app.delete('/api/my/addresses/:id', auth(), wrap(async (req, res) => {
  await db.run('DELETE FROM addresses WHERE id = ? AND user_id = ?', Number(req.params.id), req.user.id);
  res.json({ ok: true });
}));
app.put('/api/my/addresses/:id/default', auth(), wrap(async (req, res) => {
  await db.run('UPDATE addresses SET is_default = (id = ?) WHERE user_id = ?', Number(req.params.id), req.user.id);
  res.json({ ok: true });
}));

app.post('/api/orders', auth(), wrap(async (req, res) => {
  const s = await getSettings();
  if (s.maintenance_mode === '1' && !STAFF.includes(req.user.role)) throw new HttpError(503, 'The store is under maintenance. Please try again shortly.');
  const { items, coupon, payment_method } = req.body || {};
  const method = String(payment_method || '');
  if (method === 'cod' && s.cod_enabled !== '1') throw new HttpError(400, 'Cash on delivery is not available');
  if (method === 'razorpay' && !razorpayReady(s)) throw new HttpError(400, 'Online payment is not set up yet');
  if (method === 'demo' && (razorpayReady(s) || s.demo_payments !== '1')) throw new HttpError(400, 'Demo payment is disabled');
  if (!['cod', 'razorpay', 'demo'].includes(method)) throw new HttpError(400, 'Choose a payment method');
  const address = validAddress(req.body.address);
  if (!isServiceable(address.pincode, s)) throw new HttpError(400, 'Sorry, we do not deliver to this pincode yet');

  const q = await priceCart(items, coupon, method, req.user);
  const orderNo = 'BD' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();

  const order = await db.tx(async (t) => {
    const r = await t.run(`INSERT INTO orders (order_no, user_id, items_json, subtotal, discount, delivery_fee, total, coupon, payment_method, status, address_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    orderNo, req.user.id, JSON.stringify(q.lines), q.subtotal, q.discount, q.delivery_fee, q.total, q.coupon, method,
    method === 'cod' ? 'placed' : 'pending_payment', JSON.stringify(address));
    const o = await t.get('SELECT * FROM orders WHERE id = ?', r.lastInsertRowid);
    if (method === 'cod') { await reserveStock(t, o); await addEvent(t, o.id, 'placed', 'Cash on delivery order placed'); }
    else await addEvent(t, o.id, 'pending_payment', 'Waiting for payment');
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
    await db.run('UPDATE orders SET razorpay_order_id = ? WHERE id = ?', data.id, order.id);
    razorpay = { key: s.razorpay_key_id, order_id: data.id, amount: data.amount, currency: 'INR', name: s.store_name };
  }
  res.json({ order: await shapeOrder(await getOrder(order.id)), razorpay });
}));

app.post('/api/orders/:id/verify', auth(), wrap(async (req, res) => {
  const s = await getSettings();
  const o = await db.get('SELECT * FROM orders WHERE id = ? AND user_id = ?', Number(req.params.id), req.user.id);
  if (!o || !o.razorpay_order_id) throw new HttpError(404, 'Order not found');
  const { razorpay_payment_id, razorpay_signature } = req.body || {};
  const expect = crypto.createHmac('sha256', s.razorpay_key_secret).update(`${o.razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
  if (!razorpay_signature || razorpay_signature.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(razorpay_signature), Buffer.from(expect))) {
    await db.run("UPDATE orders SET payment_status = 'failed' WHERE id = ?", o.id);
    throw new HttpError(400, 'Payment verification failed');
  }
  await markPaid(o, razorpay_payment_id, 'Payment received online');
  res.json(await shapeOrder(await getOrder(o.id), true));
}));

app.post('/api/orders/:id/demo-pay', auth(), wrap(async (req, res) => {
  const s = await getSettings();
  if (razorpayReady(s) || s.demo_payments !== '1') throw new HttpError(400, 'Demo payment is disabled');
  const o = await db.get("SELECT * FROM orders WHERE id = ? AND user_id = ? AND payment_method = 'demo'", Number(req.params.id), req.user.id);
  if (!o) throw new HttpError(404, 'Order not found');
  await markPaid(o, 'demo_' + crypto.randomBytes(6).toString('hex'), 'Test payment received (demo mode)');
  res.json(await shapeOrder(await getOrder(o.id), true));
}));

// retry payment for an online order that was left unpaid
app.post('/api/my/orders/:id/pay', auth(), wrap(async (req, res) => {
  const s = await getSettings();
  const o = await db.get("SELECT * FROM orders WHERE id = ? AND user_id = ? AND status = 'pending_payment'", Number(req.params.id), req.user.id);
  if (!o) throw new HttpError(404, 'No unpaid order found');
  if (o.payment_method === 'razorpay' && razorpayReady(s) && o.razorpay_order_id) {
    return res.json({ razorpay: { key: s.razorpay_key_id, order_id: o.razorpay_order_id, amount: o.total * 100, currency: 'INR', name: s.store_name }, order: await shapeOrder(o) });
  }
  if (o.payment_method === 'demo') return res.json({ demo: true, order: await shapeOrder(o) });
  throw new HttpError(400, 'This order cannot be paid any more. Please place a new order.');
}));

app.get('/api/my/orders', auth(), wrap(async (req, res) => {
  const rows = await db.all('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC', req.user.id);
  res.json(await Promise.all(rows.map((o) => shapeOrder(o))));
}));
app.get('/api/my/orders/:id', auth(), wrap(async (req, res) => {
  const o = await db.get('SELECT * FROM orders WHERE id = ? AND user_id = ?', Number(req.params.id), req.user.id);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  res.json(await shapeOrder(o, true));
}));
app.post('/api/my/orders/:id/cancel', auth(), wrap(async (req, res) => {
  const o = await db.get('SELECT * FROM orders WHERE id = ? AND user_id = ?', Number(req.params.id), req.user.id);
  if (!o) throw new HttpError(404, 'Order not found');
  if (!['pending_payment', 'placed', 'confirmed'].includes(o.status)) throw new HttpError(400, 'This order is already packed and can no longer be cancelled');
  await db.tx(async (q) => {
    await releaseStock(q, o);
    await q.run("UPDATE orders SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?", o.id);
    await addEvent(q, o.id, 'cancelled', o.payment_status === 'paid' ? 'Cancelled by customer — refund will be processed in 5-7 days' : 'Cancelled by customer');
  });
  res.json(await shapeOrder(await getOrder(o.id), true));
}));

// ---------- owner (owner + developer) ----------
app.get('/api/owner/stats', auth(...STAFF), wrap(async (req, res) => {
  const real = "status != 'pending_payment' AND status != 'cancelled'";
  const v = async (sql) => (await db.get(sql)).v;
  const [days, revenue_total, revenue_today, revenue_month, orders_total, orders_to_ship, orders_in_transit, customers, low_stock, top_products] = await Promise.all([
    db.all(`SELECT date(created_at) d, COUNT(*) orders, SUM(total) revenue FROM orders
      WHERE ${real} AND created_at >= date('now', '-29 days') GROUP BY d ORDER BY d`),
    v(`SELECT COALESCE(SUM(total),0) v FROM orders WHERE ${real}`),
    v(`SELECT COALESCE(SUM(total),0) v FROM orders WHERE ${real} AND date(created_at) = date('now')`),
    v(`SELECT COALESCE(SUM(total),0) v FROM orders WHERE ${real} AND created_at >= date('now','start of month')`),
    v(`SELECT COUNT(*) v FROM orders WHERE ${real}`),
    v("SELECT COUNT(*) v FROM orders WHERE status IN ('placed','confirmed','packed')"),
    v("SELECT COUNT(*) v FROM orders WHERE status IN ('shipped','out_for_delivery')"),
    v("SELECT COUNT(*) v FROM users WHERE role = 'customer'"),
    db.all('SELECT id, name, size_label, stock FROM products WHERE active = 1 AND stock < 20 ORDER BY stock'),
    db.all(`SELECT json_extract(j.value,'$.name') name, json_extract(j.value,'$.size') size, SUM(json_extract(j.value,'$.qty')) qty, SUM(json_extract(j.value,'$.line_total')) revenue
      FROM orders, json_each(orders.items_json) j WHERE ${real} GROUP BY name, size ORDER BY qty DESC LIMIT 5`),
  ]);
  res.json({ revenue_total, revenue_today, revenue_month, orders_total, orders_to_ship, orders_in_transit, customers, low_stock, top_products, days });
}));

app.get('/api/owner/orders', auth(...STAFF), wrap(async (req, res) => {
  const { status, q } = req.query;
  let sql = 'SELECT o.*, u.name customer_name, u.email customer_email FROM orders o JOIN users u ON u.id = o.user_id WHERE 1=1';
  const args = [];
  if (status && status !== 'all') { sql += ' AND o.status = ?'; args.push(String(status)); }
  if (q) { sql += ' AND (o.order_no LIKE ? OR u.name LIKE ? OR u.email LIKE ? OR o.address_json LIKE ?)'; args.push(...Array(4).fill(`%${q}%`)); }
  sql += ' ORDER BY o.id DESC LIMIT 500';
  const rows = await db.all(sql, ...args);
  res.json(await Promise.all(rows.map(async (o) => ({ ...(await shapeOrder(o)), customer_name: o.customer_name, customer_email: o.customer_email }))));
}));
app.get('/api/owner/orders/:id', auth(...STAFF), wrap(async (req, res) => {
  const o = await db.get('SELECT o.*, u.name customer_name, u.email customer_email, u.phone customer_phone FROM orders o JOIN users u ON u.id = o.user_id WHERE o.id = ?', Number(req.params.id));
  if (!o) return res.status(404).json({ error: 'Order not found' });
  res.json({ ...(await shapeOrder(o, true)), customer_name: o.customer_name, customer_email: o.customer_email, customer_phone: o.customer_phone });
}));
app.put('/api/owner/orders/:id', auth(...STAFF), wrap(async (req, res) => {
  const o = await getOrder(Number(req.params.id));
  if (!o) throw new HttpError(404, 'Order not found');
  const { status, courier, tracking_no, expected_delivery, note, payment_status } = req.body || {};
  await db.tx(async (q) => {
    if (status && status !== o.status) {
      if (!STATUSES.includes(status) || status === 'pending_payment') throw new HttpError(400, 'Invalid status');
      if (o.status === 'pending_payment' && status !== 'cancelled') throw new HttpError(400, 'This order has not been paid yet');
      if (status === 'cancelled') await releaseStock(q, o);
      else if (o.status === 'cancelled') await reserveStock(q, await q.get('SELECT * FROM orders WHERE id = ?', o.id));
      await q.run("UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ?", status, o.id);
      if (status === 'delivered' && o.payment_method === 'cod') await q.run("UPDATE orders SET payment_status = 'paid' WHERE id = ?", o.id);
      await addEvent(q, o.id, status, note || (status === 'shipped' && (courier || tracking_no) ? `Shipped via ${courier || o.courier || 'courier'}${tracking_no ? ' · AWB ' + tracking_no : ''}` : null));
    } else if (note) await addEvent(q, o.id, o.status, note);
    if (payment_status && ['pending', 'paid', 'failed', 'refunded'].includes(payment_status)) await q.run('UPDATE orders SET payment_status = ? WHERE id = ?', payment_status, o.id);
    await q.run("UPDATE orders SET courier = COALESCE(?, courier), tracking_no = COALESCE(?, tracking_no), expected_delivery = COALESCE(?, expected_delivery), updated_at = datetime('now') WHERE id = ?",
      courier ?? null, tracking_no ?? null, expected_delivery ?? null, o.id);
  });
  res.json(await shapeOrder(await getOrder(o.id), true));
}));

app.get('/api/owner/products', auth(...STAFF), wrap(async (req, res) => res.json(await db.all('SELECT * FROM products ORDER BY sort, id'))));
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
app.post('/api/owner/products', auth(...STAFF), wrap(async (req, res) => {
  const f = productFields(req.body || {});
  if (await db.get('SELECT id FROM products WHERE slug = ?', f.slug)) throw new HttpError(409, 'A product with this URL slug already exists');
  const r = await db.run('INSERT INTO products (name, slug, tagline, description, category, size_label, price, mrp, stock, image, badge, active, sort) VALUES (:name, :slug, :tagline, :description, :category, :size_label, :price, :mrp, :stock, :image, :badge, :active, :sort)', f);
  res.json(await db.get('SELECT * FROM products WHERE id = ?', r.lastInsertRowid));
}));
app.put('/api/owner/products/:id', auth(...STAFF), wrap(async (req, res) => {
  const f = productFields(req.body || {});
  const id = Number(req.params.id);
  if (await db.get('SELECT id FROM products WHERE slug = ? AND id != ?', f.slug, id)) throw new HttpError(409, 'Another product already uses this URL slug');
  await db.run('UPDATE products SET name=:name, slug=:slug, tagline=:tagline, description=:description, category=:category, size_label=:size_label, price=:price, mrp=:mrp, stock=:stock, image=:image, badge=:badge, active=:active, sort=:sort WHERE id=:id',
    { ...f, id });
  res.json(await db.get('SELECT * FROM products WHERE id = ?', id));
}));
app.delete('/api/owner/products/:id', auth(...STAFF), wrap(async (req, res) => {
  // soft delete: old orders keep referring to it
  await db.run('UPDATE products SET active = 0 WHERE id = ?', Number(req.params.id));
  res.json({ ok: true });
}));

app.get('/api/owner/customers', auth(...STAFF), wrap(async (req, res) => {
  res.json(await db.all(`SELECT u.id, u.name, u.email, u.phone, u.created_at,
      COUNT(o.id) orders, COALESCE(SUM(CASE WHEN o.status NOT IN ('pending_payment','cancelled') THEN o.total END),0) spent, MAX(o.created_at) last_order
    FROM users u LEFT JOIN orders o ON o.user_id = u.id WHERE u.role = 'customer' GROUP BY u.id ORDER BY spent DESC`));
}));

app.get('/api/owner/coupons', auth(...STAFF), wrap(async (req, res) => res.json(await db.all('SELECT * FROM coupons ORDER BY code'))));
app.post('/api/owner/coupons', auth(...STAFF), wrap(async (req, res) => {
  const { code, type, value, min_order, active, expires_at, first_order_only } = req.body || {};
  const c = String(code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{3,20}$/.test(c)) throw new HttpError(400, 'Code must be 3-20 letters/numbers');
  if (!['percent', 'flat'].includes(type) || !(Number(value) > 0)) throw new HttpError(400, 'Invalid discount');
  if (type === 'percent' && Number(value) > 90) throw new HttpError(400, 'Percent discount cannot exceed 90%');
  const firstOnly = first_order_only === true || first_order_only === 1 || first_order_only === 'on' ? 1 : 0;
  await db.run(`INSERT INTO coupons (code, type, value, min_order, active, expires_at, first_order_only) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET type=excluded.type, value=excluded.value, min_order=excluded.min_order, active=excluded.active, expires_at=excluded.expires_at, first_order_only=excluded.first_order_only`,
  c, type, Math.round(Number(value)), Math.round(Number(min_order) || 0), active === false || active === 0 ? 0 : 1, expires_at || null, firstOnly);
  res.json({ ok: true });
}));
app.delete('/api/owner/coupons/:code', auth(...STAFF), wrap(async (req, res) => {
  await db.run('DELETE FROM coupons WHERE code = ?', req.params.code);
  res.json({ ok: true });
}));

const OWNER_KEYS = ['store_name', 'tagline', 'announcement', 'support_phone', 'support_email', 'fssai_no', 'delivery_fee', 'free_delivery_above', 'cod_enabled', 'cod_fee', 'serviceable_pincodes', 'delivery_days',
  'legal_name', 'business_address', 'gstin', 'jurisdiction_city', 'support_hours', 'return_window_hours'];
const DEV_KEYS = ['razorpay_key_id', 'razorpay_key_secret', 'razorpay_webhook_secret', 'demo_payments', 'maintenance_mode',
  'site_url', 'smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass', 'mail_from'];
const SECRET_KEYS = ['razorpay_key_secret', 'razorpay_webhook_secret', 'smtp_pass'];

app.get('/api/owner/settings', auth(...STAFF), wrap(async (req, res) => {
  const s = await getSettings(); res.json(Object.fromEntries(OWNER_KEYS.map((k) => [k, s[k]])));
}));
app.put('/api/owner/settings', auth(...STAFF), wrap(async (req, res) => {
  for (const k of OWNER_KEYS) if (k in (req.body || {})) await setSetting(k, req.body[k]);
  log('info', { path: '/api/owner/settings', user_id: req.user.id, msg: 'Store settings changed: ' + Object.keys(req.body || {}).join(', ') });
  res.json({ ok: true });
}));

// ---------- developer ----------
app.get('/api/dev/health', auth('developer'), wrap(async (req, res) => {
  const c = async (sql) => (await db.get(sql)).c;
  const s = await getSettings();
  const mem = process.memoryUsage();
  let dbSize = 0;
  if (db.remote) { try { dbSize = (await db.get('SELECT page_count * page_size AS s FROM pragma_page_count(), pragma_page_size()')).s; } catch {} }
  else { try { dbSize = fs.statSync(DB_PATH).size + (fs.existsSync(DB_PATH + '-wal') ? fs.statSync(DB_PATH + '-wal').size : 0); } catch {} }
  const [users, products, orders, logs, requests_1h, errors_24h, avg] = await Promise.all([
    c('SELECT COUNT(*) c FROM users'), c('SELECT COUNT(*) c FROM products'), c('SELECT COUNT(*) c FROM orders'), c('SELECT COUNT(*) c FROM logs'),
    c("SELECT COUNT(*) c FROM logs WHERE created_at >= datetime('now','-1 hour') AND method IS NOT NULL"),
    c("SELECT COUNT(*) c FROM logs WHERE level = 'error' AND created_at >= datetime('now','-1 day')"),
    db.get("SELECT AVG(ms) v FROM logs WHERE created_at >= datetime('now','-1 hour') AND ms IS NOT NULL"),
  ]);
  res.json({
    status: 'ok', node: process.version, platform: `${os.type()} ${os.release()}${process.env.VERCEL ? ' (Vercel)' : process.env.RENDER ? ' (Render)' : ''}`, uptime_s: Math.round((Date.now() - STARTED_AT) / 1000),
    memory_mb: Math.round(mem.rss / 1048576), heap_mb: Math.round(mem.heapUsed / 1048576), load: os.loadavg().map((x) => x.toFixed(2)),
    db_size_kb: Math.round((dbSize || 0) / 1024), database: db.remote ? 'Turso (hosted)' : 'local file',
    counts: { users, products, orders, logs },
    requests_1h, errors_24h, avg_ms_1h: Math.round(avg?.v || 0),
    payments: { razorpay: razorpayReady(s) ? (s.razorpay_key_id.startsWith('rzp_live') ? 'live' : 'test') : 'not configured', webhook: Boolean(s.razorpay_webhook_secret), demo: s.demo_payments === '1' },
    email: emailReady(s) ? s.smtp_host : 'not configured',
    site_url: process.env.SITE_URL || s.site_url || '',
    maintenance_mode: s.maintenance_mode === '1',
    env_overrides: ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET', 'APP_SECRET', 'SITE_URL', 'TRUST_PROXY', 'TURSO_DATABASE_URL', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS'].filter((k) => process.env[k]),
  });
}));
app.get('/api/dev/settings', auth('developer'), wrap(async (req, res) => {
  const s = await getSettings();
  res.json(Object.fromEntries(DEV_KEYS.map((k) => [k, SECRET_KEYS.includes(k) ? (s[k] ? '••••' + s[k].slice(-4) : '') : s[k]])));
}));
// The owner may set the outgoing-email settings too (so password resets work even if the developer login is lost).
const OWNER_EMAIL_KEYS = ['smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass', 'mail_from'];
app.put('/api/dev/settings', auth('developer', 'owner'), wrap(async (req, res) => {
  const b = req.body || {};
  if (req.user.role === 'owner' && Object.keys(b).some((k) => !OWNER_EMAIL_KEYS.includes(k))) throw new HttpError(403, 'The owner can only change the email settings');
  if (b.site_url && !/^https?:\/\/[^\s/]+\/?$/.test(String(b.site_url).trim())) return res.status(400).json({ error: 'Site URL must look like https://yourdomain.in' });
  if (b.smtp_port && !/^\d{2,5}$/.test(String(b.smtp_port))) return res.status(400).json({ error: 'SMTP port must be a number' });
  for (const k of DEV_KEYS) {
    if (!(k in b)) continue;
    if (SECRET_KEYS.includes(k) && String(b[k]).startsWith('••••')) continue; // unchanged masked value
    await setSetting(k, String(b[k]).trim());
  }
  log('info', { path: '/api/dev/settings', user_id: req.user.id, msg: 'Developer settings changed: ' + Object.keys(b).join(', ') });
  res.json({ ok: true });
}));
// One-time setup from the store owner's Mac: `node scripts/send-email-to-live.js` sends the Gmail settings that
// already work on the Mac. It proves itself with a random token kept only on that Mac; Vercel holds just its SHA-256
// (SETUP_TOKEN_SHA256). Without that env var this endpoint does nothing.
app.post('/api/setup/email', wrap(async (req, res) => {
  rateLimit('setup:' + req.ip);
  const want = String(process.env.SETUP_TOKEN_SHA256 || '').trim().toLowerCase();
  const got = sha(String(req.body?.token || ''));
  if (!/^[0-9a-f]{64}$/.test(want) || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) throw new HttpError(403, 'Not allowed');
  const b = req.body || {};
  const host = String(b.smtp_host || '').trim(), user = String(b.smtp_user || '').trim(), pass = String(b.smtp_pass || '').replace(/\s+/g, '');
  const port = String(b.smtp_port || '465').trim();
  if (!host || !user || !pass || !/^\d{2,5}$/.test(port)) throw new HttpError(400, 'Email server, port, address and password are all needed');
  for (const [k, v] of Object.entries({ smtp_host: host, smtp_port: port, smtp_user: user, smtp_pass: pass })) await setSetting(k, v);
  log('info', { path: req.path, msg: 'Email settings set from the owner\'s Mac (setup token)' });
  try { await sendMail({ to: user, subject: 'Your live store can send email', text: 'Email sending works on the live store. "Forgot password" codes will now be delivered.' }); }
  catch (e) { log('error', { path: req.path, msg: 'Setup test email failed: ' + e.message }); throw new HttpError(502, 'Saved, but Gmail refused to send: ' + e.message); }
  res.json({ ok: true, sent_to: user });
}));
app.post('/api/dev/test-email', auth('developer', 'owner'), wrap(async (req, res) => {
  const to = String(req.body?.to || req.user.email).trim();
  try { await sendMail({ to, subject: 'Test email from your store', text: 'Email sending works. Password reset emails will be delivered.' }); }
  catch (e) { log('error', { path: req.path, msg: 'Test email failed: ' + e.message }); throw new HttpError(502, 'Could not send: ' + e.message); }
  res.json({ ok: true });
}));

app.get('/api/dev/users', auth('developer'), wrap(async (req, res) => {
  res.json(await db.all('SELECT id, name, email, phone, role, active, created_at FROM users ORDER BY id'));
}));
app.put('/api/dev/users/:id', auth('developer'), wrap(async (req, res) => {
  const { role, active } = req.body || {};
  const id = Number(req.params.id);
  if (id === req.user.id && (role && role !== 'developer' || active === false)) throw new HttpError(400, 'You cannot demote or disable your own account');
  if (role) { if (!['customer', 'owner', 'developer'].includes(role)) throw new HttpError(400, 'Invalid role'); await db.run('UPDATE users SET role = ? WHERE id = ?', role, id); }
  if (typeof active === 'boolean') await db.run('UPDATE users SET active = ? WHERE id = ?', active ? 1 : 0, id);
  if (req.body.password) {
    if (String(req.body.password).length < 6) throw new HttpError(400, 'Password must be at least 6 characters');
    await db.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(String(req.body.password)), id);
  }
  log('info', { path: req.path, user_id: req.user.id, msg: `User ${id} updated: ${Object.keys(req.body || {}).filter((k) => k !== 'password').join(', ')}${req.body.password ? ', password' : ''}` });
  res.json({ ok: true });
}));
app.get('/api/dev/logs', auth('developer'), wrap(async (req, res) => {
  const { level, q } = req.query;
  let sql = 'SELECT * FROM logs WHERE 1=1'; const a = [];
  if (level && level !== 'all') { sql += ' AND level = ?'; a.push(String(level)); }
  if (q) { sql += ' AND (path LIKE ? OR msg LIKE ?)'; a.push(`%${q}%`, `%${q}%`); }
  res.json(await db.all(sql + ' ORDER BY id DESC LIMIT 300', ...a));
}));
app.delete('/api/dev/logs', auth('developer'), wrap(async (req, res) => { await db.run('DELETE FROM logs'); res.json({ ok: true }); }));
// Backup: a JSON copy of every table (works for the local file and for a hosted database alike).
// Logs and the token secret are left out; password hashes are included so the backup can fully restore accounts.
const BACKUP_TABLES = ['settings', 'users', 'products', 'addresses', 'coupons', 'orders', 'order_events'];
app.get('/api/dev/backup', auth('developer'), wrap(async (req, res) => {
  const data = { exported_at: new Date().toISOString(), tables: {} };
  for (const t of BACKUP_TABLES) data.tables[t] = await db.all(`SELECT * FROM ${t}`);
  data.tables.settings = data.tables.settings.filter((r) => r.key !== 'app_secret');
  res.set('Content-Disposition', `attachment; filename="bajrang-dairy-backup-${new Date().toISOString().slice(0, 10)}.json"`);
  res.json(data);
}));

// ---------- static + errors ----------
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
app.use((err, req, res, next) => {
  const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
  if (status >= 500) console.error(err);
  res.locals.errorMessage = status >= 500 ? (err.stack || err.message).slice(0, 1000) : err.message;
  res.status(status).json({ error: status >= 500 ? 'Something went wrong. Please try again.' : err.message });
});

// `npm start` runs a normal server; on Vercel the exported app is used as a serverless function instead.
if (require.main === module) {
  ready().then(() => {
    app.listen(PORT, HOST, () => console.log(`Bajrang Dairy store running at http://localhost:${PORT}` + (HOST === '127.0.0.1' ? ' (this computer only)' : ` (listening on ${HOST})`)));
  }).catch((e) => { console.error('Could not start:', e.message); process.exit(1); });
}
module.exports = app;
