# Doors

A landlord dashboard for long-term rentals that looks like a spreadsheet: tenants, rent, loans, repairs, expenses, and yearly profit and loss.

## Run it on your Mac

1. Install Node.js (the LTS version, 20 or newer) from https://nodejs.org
2. Unzip this folder. Open Terminal, type `cd ` (with a space), drag the folder in, and press Return.
3. Run `npm install` once.
4. Run `npm start`, then open http://localhost:3000

Create an account and tap **Load sample data**, or enter your own. Records are saved in the `data` folder, so back that folder up and don't delete it. Press Control+C in Terminal to stop.

Emails don't really send on your computer. They appear at http://localhost:3000/outbox, including the link to confirm your address. The outbox empties when you stop the app.

Moving from an earlier copy of Doors? Copy its `data` folder into this one before you start.

## Try online payments with pretend money

1. Make a separate Stripe account for Doors at https://dashboard.stripe.com. Stay in a sandbox (test mode).
2. Open **Connect** in the Stripe menu and choose to set up a platform. This lets landlords have their own accounts under Doors.
3. In Stripe's payment method settings, make sure cards and ACH Direct Debit are on.
4. Copy the test secret key from https://dashboard.stripe.com/test/apikeys. It starts with `sk_test_`. Don't email it or paste it into a chat.
5. In Terminal, run `npm run stripe-key`, paste the key, then run `npm start`.
6. In Doors, tap **Online payments**, choose your state, and go through Stripe's form. Use its test-data buttons where it offers them.
7. Tap **Rent email** on a tenant, then **Send now**. Open the email in the outbox and pay.

Test details: choose the test bank Stripe offers, or card 4242 4242 4242 4242 (credit) or 4000 0566 5566 5556 (debit), with any future date and any code. Bank payments show as processing until Doors checks again, which takes up to 5 minutes or a page reload.

## What works

- Landlord accounts, private records, tenants, archive, loans, repairs, expenses, profit and loss, new year
- Rent emails at 9 AM on the 28th, at most one automatic email per tenant per month, plus Send now
- Online rent payments: bank first, then debit or credit card, paid straight to the landlord's own Stripe account
- Processing, paid, failed, refunded and reversed payments, with an email to both people when a payment fails or is reversed
- Autopay on the 28th with the tenant's consent saved, and a way to turn it off. It stops by itself if the amount, bank or card changes, or the tenant is archived.
- The credit card fee, limited by state. It stays off with a live key until `CREDIT_CARD_FEE_APPROVED=yes` is set.

## What landlords pay

Landlords choose $9.99 a month or $79 a year on `/subscribe`, with a card, after 45 free days. The money goes to the Doors Stripe account. Prices and the trial length are at the top of `lib/billing.js`. Doors creates the prices in Stripe by itself the first time, and checks subscriptions with Stripe on its own, so there is no extra webhook. If a subscription ends, records stay but rent emails and autopay stop, and tenants on autopay are told. The launch switches are in `.env.example`.

## Next steps, in order

1. Try payments with a Stripe test key and fix anything that turns up.
2. Put Doors online: hosting, database backups, domain, email, privacy policy and terms. (Account deletion is built.)
3. The iPhone app with Apple subscriptions, $9.99 a month or $79 a year. Tenants use Doors free.
4. Lease upload and tenant signing, then the payment choice.
5. Before real rent: attorney review of the consent wording and card fee, and a trial on your own rentals.

## Going live

It needs a host that runs Node all the time, a Postgres database with daily backups, a domain, a Resend account for email, and a live Stripe key. Set the values in `.env.example`.

In Stripe, add a webhook for events on **connected accounts**, pointed at `https://your-domain.com/stripe/webhook`, with these events: `account.updated`, `checkout.session.completed`, `setup_intent.succeeded`, `payment_intent.succeeded`, `payment_intent.processing`, `payment_intent.payment_failed`, `payment_intent.canceled`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`. Don't invite other landlords before the steps above are finished.

## How the code fits together

- `server.js` starts the site and checks for due rent emails every 5 minutes.
- `lib/app.js` has the routes, `lib/store.js` checks and saves records, `lib/rent.js` sends rent emails, `lib/pay.js` handles rent payments, `lib/billing.js` handles landlord subscriptions, `lib/auth.js` handles passwords and sessions, `lib/mail.js` sends email, and `lib/db.js` opens the database.
- `public/app.js` keeps the landlord's records in the browser and sends only what changed.
- Database changes go in a new numbered file in `migrations/`.
- Money is whole cents in the database. `month` is `year*12 + (0..11)`.
- Only the last 4 digits of loan account numbers are kept. Card and bank numbers belong on Stripe's pages, never here.

Run the tests with `npm test`.
