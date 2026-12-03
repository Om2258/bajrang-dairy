#!/usr/bin/env node
// Copies the Gmail settings that already work in the store on this Mac to the live store, so its
// "Forgot password" codes get delivered too — without typing the password into Vercel.
//
//   node scripts/send-email-to-live.js init   → makes a random setup token (kept only on this Mac, in
//                                              ~/.bajrang-dairy-setup-token) and prints its SHA-256 for
//                                              Vercel's SETUP_TOKEN_SHA256 environment variable
//   node scripts/send-email-to-live.js        → sends the email settings to the live store and asks it
//                                              to send a test email
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@libsql/client');

const SITE = (process.env.SITE || 'https://bajrang-dairy.vercel.app').replace(/\/+$/, '');
const TOKEN_FILE = path.join(os.homedir(), '.bajrang-dairy-setup-token');
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

(async () => {
  if (process.argv[2] === 'init') {
    if (!fs.existsSync(TOKEN_FILE)) fs.writeFileSync(TOKEN_FILE, crypto.randomBytes(32).toString('base64url'), { mode: 0o600 });
    console.log('SETUP_TOKEN_SHA256=' + sha(fs.readFileSync(TOKEN_FILE, 'utf8').trim()));
    return;
  }
  if (!fs.existsSync(TOKEN_FILE)) throw new Error('No setup token on this Mac yet. Run: node scripts/send-email-to-live.js init');
  const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();

  const db = createClient({ url: 'file:' + path.join(__dirname, '..', 'data', 'store.db') });
  const s = Object.fromEntries((await db.execute("SELECT key, value FROM settings WHERE key LIKE 'smtp_%'")).rows.map((r) => [r.key, r.value]));
  if (!s.smtp_pass) throw new Error('Email is not set up on this Mac yet. Run: node scripts/set-local-email.js <16-letter App Password>');

  console.log(`\nSending the Gmail settings (${s.smtp_user}) to ${SITE} …`);
  const res = await fetch(SITE + '/api/setup/email', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, smtp_host: s.smtp_host, smtp_port: s.smtp_port, smtp_user: s.smtp_user, smtp_pass: s.smtp_pass }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `The live store answered HTTP ${res.status}`);
  console.log(`✓ Saved on the live store\n✓ Test email sent to ${data.sent_to} (check Inbox, Spam and All Mail)\n\n"Forgot password" on ${SITE} now emails 6-digit codes.\n`);
})().catch((e) => { console.error('\n✗ ' + e.message + '\n'); process.exit(1); });
