import express from "express";
import type pg from "pg";
import Stripe from "stripe";
import { handleEvent } from "./events.js";

export type AppDeps = {
  pool: pg.Pool;
  stripe: Stripe;
  webhookSecret: string;
};

export function createApp({ pool, stripe, webhookSecret }: AppDeps) {
  const app = express();

  // The webhook route must see the body exactly as Stripe sent it (raw bytes).
  // The signature is computed over those bytes; if express.json() parsed and
  // re-serialised the body first, a single changed space would break the check.
  // So this route is registered BEFORE express.json() and uses express.raw().
  app.post("/webhook", express.raw({ type: "application/json" }), async (req, res) => {
    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'] ?? "", webhookSecret)

    } catch {
      // Not from Stripe (or tampered with). 400 = "bad request, don't trust it".
      return res.status(400).send("Invalid signature");
    }

    try {
      const result = await handleEvent(pool, event);
      // A duplicate also gets 200: "already handled, stop resending".
      return res.status(200).json({ received: true, result });
    } catch (err) {
      // Our side failed (e.g. database down). 500 tells Stripe to retry later,
      // so the payment is not lost.
      console.error("Failed to handle event", event.id, err);
      return res.status(500).send("Could not process event");
    }
  });

  app.use(express.json());

  // Create an order and a Stripe Checkout page for it. The customer pays on
  // Stripe's page; we only learn the result through the webhook above.
  app.post("/orders", async (req, res) => {
    const { amountCents, currency } = req.body ?? {};
    if (!Number.isInteger(amountCents) || amountCents <= 0 || typeof currency !== "string") {
      return res.status(400).json({ error: "amountCents (positive integer) and currency are required" });
    }

    const { rows } = await pool.query<{ id: string }>(
      "INSERT INTO orders (amount_cents, currency) VALUES ($1, $2) RETURNING id",
      [amountCents, currency.toLowerCase()],
    );
    const orderId = rows[0].id;

    let session: Stripe.Checkout.Session;
    try {
      session = await stripe.checkout.sessions.create({
        mode: "payment",
        line_items: [{
          quantity: 1,
          price_data: { currency, unit_amount: amountCents, product_data: { name: `Order ${orderId}` } },
        }],
        client_reference_id: orderId,
        success_url: "https://example.com/success",
        cancel_url: "https://example.com/cancel",
      });
    } catch (err) {
      console.error("Stripe could not create a checkout session for order", orderId, err);
      return res.status(502).json({ error: "Payment provider unavailable" });
    }

    // The webhook finds the order by this id.
    await pool.query("UPDATE orders SET checkout_session_id = $1 WHERE id = $2", [session.id, orderId]);
    return res.status(201).json({ orderId, checkoutUrl: session.url });
  });

  return app;
}
