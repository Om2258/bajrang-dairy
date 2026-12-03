#!/usr/bin/env node
// Sets up Gmail sending for the store running on THIS Mac (data/store.db), so "Forgot password" emails work.
// No store login needed: it writes straight into the local database file.
// Usage: node scripts/set-local-email.js
const path = require('path');
const readline = require('readline');
const nodemailer = require('nodemailer');
const { createClient } = require('@libsql/client');

const DB = 'file:' + path.join(__dirname, '..', 'data', 'store.db');
const GMAIL = 'ombarve01@gmail.com';

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    if (hidden) rl._writeToOutput = (s) => { if (!muted) rl.output.write(s); };
    rl.question(question, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a.trim()); });
    muted = hidden;
  });
}

(async () => {
  console.log('\nBajrang Dairy — set up email for the store on this Mac\n');
  // The App Password can also be given on the command line (all 16 letters, spaces allowed), so no questions are asked.
  const fromArgs = process.argv.slice(2).join('');
  const user = fromArgs ? GMAIL : (await ask(`Gmail address that sends the emails [${GMAIL}]: `)) || GMAIL;
  const pass = (fromArgs || await ask('Gmail App Password, 16 letters (nothing shows while you paste): ', true)).replace(/\s+/g, '');
  if (!/^[a-zA-Z]{16}$/.test(pass)) throw new Error('A Gmail App Password is exactly 16 letters. Create one at https://myaccount.google.com/apppasswords (your normal Gmail password will not work).');

  console.log('Checking the password with Gmail…');
  const transport = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user, pass } });
  try { await transport.verify(); }
  catch (e) { throw new Error('Gmail did not accept it: ' + e.message + '\n  Make sure it is an App Password for ' + user + ', not your normal password.'); }
  console.log('✓ Gmail accepted the App Password');

  const db = createClient({ url: DB });
  const values = { smtp_host: 'smtp.gmail.com', smtp_port: '465', smtp_user: user, smtp_pass: pass, mail_from: '', site_url: 'http://localhost:3000' };
  for (const [k, v] of Object.entries(values)) {
    await db.execute({ sql: 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', args: [k, v] });
  }
  console.log('✓ Saved in the store on this Mac');

  await transport.sendMail({ from: `Bajrang Ghee <${user}>`, to: user, subject: 'Test email from your store', text: 'Email sending works. "Forgot password" emails will now be delivered.' });
  console.log(`✓ Test email sent to ${user} (check Inbox, Spam and All Mail)\n\n"Forgot password" on http://localhost:3000 now emails 6-digit reset codes.\n`);
})().catch((e) => { console.error('\n✗ ' + e.message + '\n'); process.exit(1); });
