#!/usr/bin/env node
// Saves the Gmail App Password on the live store (Developer → Outgoing email) and sends a test email.
// Log in with the owner or the developer account.
// Usage: node scripts/set-email-password.js [site]   (default https://bajrang-dairy.vercel.app)
// Everything you type is sent only to your own site; passwords are hidden while typing.
const readline = require('readline');

const SITE = (process.argv[2] || 'https://bajrang-dairy.vercel.app').replace(/\/+$/, '');

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    if (hidden) rl._writeToOutput = (s) => { if (!muted) rl.output.write(s); }; // print the question, then nothing typed
    rl.question(question, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a.trim()); });
    muted = hidden;
  });
}

async function call(path, { method = 'GET', body, token } = {}) {
  const res = await fetch(SITE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

(async () => {
  console.log(`\nBajrang Dairy — save the email password on ${SITE}\n`);
  const email = (await ask('Owner or developer email [ombarve01@gmail.com]: ')) || 'ombarve01@gmail.com';
  const password = await ask('Password for that account (nothing shows while you type): ', true);
  const { token, user } = await call('/api/auth/login', { method: 'POST', body: { email, password } });
  if (!['owner', 'developer'].includes(user.role)) throw new Error('That is a customer account. Use the owner or developer login.');
  console.log(`✓ Logged in as ${user.role}\n`);

  const appPass = (await ask('Gmail App Password, 16 letters (nothing shows while you paste): ', true)).replace(/\s+/g, '');
  if (!/^[a-zA-Z]{16}$/.test(appPass)) throw new Error('A Gmail App Password is exactly 16 letters. Create one at https://myaccount.google.com/apppasswords');
  await call('/api/dev/settings', { method: 'PUT', token, body: { smtp_pass: appPass } });
  console.log('✓ Email password saved on the live site');

  const to = (await ask('\nSend a test email to [ombarve01@gmail.com]: ')) || 'ombarve01@gmail.com';
  await call('/api/dev/test-email', { method: 'POST', token, body: { to } });
  console.log(`✓ Test email sent to ${to} (check Inbox, Spam and All Mail)\n\nForgot-password emails will now be delivered.`);
})().catch((e) => { console.error('\n✗ ' + e.message + '\n'); process.exit(1); });
