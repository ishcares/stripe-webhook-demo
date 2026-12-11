# Stripe webhooks that never charge twice or miss a payment

A small Node.js + TypeScript + PostgreSQL service that takes payments with
Stripe Checkout and handles Stripe's webhooks safely.

## The problem

When a customer pays on Stripe's checkout page, your app only finds out through
a **webhook**: Stripe sends an HTTP request to your server saying "this payment
succeeded". The basic webhook code from tutorials works in a demo, then breaks in
production in four ways:

| What goes wrong | What the customer or business sees |
|---|---|
| Stripe sends the same event again (it retries whenever it is unsure you got it) | Order fulfilled twice, two emails, two shipments |
| Your server or database fails for a moment | Customer paid, order stuck on "pending" forever |
| Events arrive in a different order than they happened | A paid order is marked "failed" by a late "expired" event |
| Anyone can send a request to your webhook URL | Someone fakes a "payment succeeded" message and gets the product for free |

## How this project prevents each one

1. **Only trust Stripe.** Every request's `Stripe-Signature` header is verified
   with `stripe.webhooks.constructEvent` against the **raw** request body. A wrong,
   missing or tampered signature gets `400` and changes nothing.

2. **Handle each event once.** Every event id is stored in `processed_events`,
   where it is the primary key. The database itself refuses a second copy, so this
   holds even when several copies arrive at the same moment. A duplicate gets
   `200` ("already handled") so Stripe stops resending it.

3. **Never go backwards.** An order's status only changes while it is still
   `pending`. Once it is `paid`, a late or out-of-order event cannot change it.

4. **Never lose an event.** Saving the event id and updating the order happen in
   one database transaction. If anything fails, nothing is saved and the endpoint
   answers `500`, so Stripe sends the event again later and it is processed then.

The handler only does two quick database writes before answering, so Stripe gets
its response well within its timeout.

## Proof: the tests

`test/webhook.test.ts` runs against a real PostgreSQL database and signs events
the same way Stripe does. Each safety rule has a test, and each test was checked
by breaking that rule in the code and watching the test fail.

| Test | Rule |
|---|---|
| valid event marks the order paid | basic flow |
| resent event, and 5 copies at the same moment, are handled once | 2 |
| wrong secret, no signature, or a changed body is rejected | 1 |
| a late `expired` event does not undo a payment | 3 |
| a database failure answers 500, saves nothing, and the retry succeeds | 4 |

```
 Test Files  1 passed (1)
      Tests  11 passed (11)
```

## Run it

Needs Node.js 22+ and Docker.

```bash
docker compose up -d   # PostgreSQL + stripe-mock (a local fake of the Stripe API)
npm install
npm test
```

To run the server locally, copy `.env.example` to `.env`, then:

```bash
npm run dev
curl -X POST http://localhost:3000/orders -H "Content-Type: application/json" -d '{"amountCents": 2000, "currency": "usd"}'
```

With a real Stripe test account, remove `STRIPE_API_BASE` from `.env`, set your
`sk_test_...` key, and forward webhooks with the Stripe CLI:

```bash
stripe listen --forward-to localhost:3000/webhook   # prints the whsec_... secret for .env
```

## Endpoints

| Method | Path | What it does |
|---|---|---|
| `POST` | `/orders` | Creates a pending order and a Stripe Checkout Session; returns the checkout URL |
| `POST` | `/webhook` | Receives Stripe events (`checkout.session.completed`, `async_payment_succeeded`, `async_payment_failed`, `expired`) |

## Files

| File | Purpose |
|---|---|
| `src/app.ts` | HTTP routes, signature check |
| `src/events.ts` | Duplicate guard, status rules, transaction |
| `src/schema.sql` | `orders` and `processed_events` tables |
| `test/webhook.test.ts` | The tests above |
