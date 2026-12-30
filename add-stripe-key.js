// npm run stripe-key : saves your Stripe TEST key in the private .env file on this computer.
import { createInterface } from 'node:readline/promises';
import { readFile, writeFile } from 'node:fs/promises';
const rl = createInterface({ input: process.stdin, output: process.stdout });
const key = (await rl.question('\nPaste your Stripe test secret key (it starts with sk_test_), then press Return:\n')).trim(); rl.close();
if (!/^sk_test_\w+$/.test(key)) { console.error('\nThat is not a test secret key, so nothing was saved. Use the one that starts with sk_test_.'); process.exit(1); }
const old = await readFile('.env', 'utf8').catch(() => '');
await writeFile('.env', old.split('\n').filter(l => l && !l.startsWith('STRIPE_SECRET_KEY=')).concat(`STRIPE_SECRET_KEY=${key}`).join('\n') + '\n', { mode: 0o600 });
console.log('\nSaved. Now run: npm start');
