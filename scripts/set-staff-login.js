#!/usr/bin/env node
// Change a staff login (owner / developer) from the store computer.
// The password is typed with hidden input and never shown or saved anywhere except as a hash in the database.
//   node scripts/set-staff-login.js owner you@example.com
//   node scripts/set-staff-login.js developer            (keeps the current email)
try { process.loadEnvFile(require('path').join(__dirname, '..', '.env')); } catch { /* optional */ }
const readline = require('readline');
const { db, ready, hashPassword, verifyPassword } = require('../db');

const [role, newEmail] = process.argv.slice(2);
if (!['owner', 'developer'].includes(role)) {
  console.error('Usage: node scripts/set-staff-login.js owner|developer [new-email]');
  process.exit(1);
}

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.startsWith(question)) rl.output.write(question); }; // echo nothing the user types
    rl.question(question, (answer) => { rl.output.write('\n'); rl.close(); resolve(answer); });
  });
}

(async () => {
  await ready();
  const users = await db.all('SELECT * FROM users WHERE role = ? ORDER BY id', role);
  if (users.length !== 1) { console.error(`Expected one ${role} account, found ${users.length}. Use Developer → Users & Roles instead.`); process.exit(1); }
  const u = users[0];
  let email = u.email;
  if (newEmail) {
    email = newEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { console.error('That email does not look right.'); process.exit(1); }
    if (await db.get('SELECT id FROM users WHERE email = ? AND id != ?', email, u.id)) { console.error('Another account already uses that email.'); process.exit(1); }
  }
  console.log(`Changing the ${role} login (${u.email}${email !== u.email ? ' → ' + email : ''}). Typing is hidden.`);
  const pw = await askHidden('New password (10+ characters): ');
  if (pw.length < 10) { console.error('Too short — use at least 10 characters. Nothing changed.'); process.exit(1); }
  if (['owner123', 'dev12345'].includes(pw) || verifyPassword(pw, u.password_hash)) { console.error('Pick a new password, not the demo or current one. Nothing changed.'); process.exit(1); }
  const again = await askHidden('Type it again: ');
  if (again !== pw) { console.error('The two passwords did not match. Nothing changed.'); process.exit(1); }
  await db.run('UPDATE users SET email = ?, password_hash = ? WHERE id = ?', email, hashPassword(pw), u.id);
  console.log(`Done. Log in as ${email} with your new password. Other devices signed in to this account are signed out.`);
})();
