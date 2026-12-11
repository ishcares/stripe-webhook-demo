import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { createPool, migrate } from "../src/db.js";
import { createStripe } from "../src/stripe.js";

// Runs against the real Postgres and stripe-mock from docker-compose.yml.
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://app:app@localhost:5433/payments";
const STRIPE_API_BASE = process.env.STRIPE_API_BASE ?? "http://localhost:12111";
const WEBHOOK_SECRET = "whsec_test_secret";

const pool = createPool(DATABASE_URL);
const stripe = createStripe("sk_test_123", STRIPE_API_BASE);
const app = createApp({ pool, stripe, webhookSecret: WEBHOOK_SECRET });

// A Stripe event, shaped like the real ones (only the fields the app reads).
function checkoutEvent(id: string, type: string, sessionId: string, paymentStatus = "paid") {
  return JSON.stringify({
    id,
    object: "event",
    type,
    data: { object: { id: sessionId, object: "checkout.session", payment_status: paymentStatus } },
  });
}

// Sends a body to /webhook with a Stripe-Signature made from `secret`,
// exactly as Stripe would sign it.
function send(body: string, secret = WEBHOOK_SECRET) {
  const signature = stripe.webhooks.generateTestHeaderString({ payload: body, secret });
  return request(app)
    .post("/webhook")
    .set("Content-Type", "application/json")
    .set("Stripe-Signature", signature)
    .send(body);
}

async function createOrder(sessionId: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO orders (amount_cents, currency, checkout_session_id) VALUES (2000, 'usd', $1) RETURNING id",
    [sessionId],
  );
  return rows[0].id;
}

async function orderStatus(id: string): Promise<string> {
  const { rows } = await pool.query<{ status: string }>("SELECT status FROM orders WHERE id = $1", [id]);
  return rows[0].status;
}

async function storedEvents(): Promise<number> {
  const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM processed_events");
  return rows[0].n;
}

beforeAll(() => migrate(pool));
beforeEach(() => pool.query("TRUNCATE orders, processed_events RESTART IDENTITY"));
afterAll(() => pool.end());

describe("valid event", () => {
  it("marks the order paid and records the event", async () => {
    const orderId = await createOrder("cs_1");

    const res = await send(checkoutEvent("evt_1", "checkout.session.completed", "cs_1"));

    expect(res.status).toBe(200);
    expect(res.body.result).toBe("processed");
    expect(await orderStatus(orderId)).toBe("paid");
    expect(await storedEvents()).toBe(1);
  });

  it("waits for the async result when the payment is not finished yet", async () => {
    const orderId = await createOrder("cs_1");

    await send(checkoutEvent("evt_1", "checkout.session.completed", "cs_1", "unpaid"));
    expect(await orderStatus(orderId)).toBe("pending");

    await send(checkoutEvent("evt_2", "checkout.session.async_payment_succeeded", "cs_1"));
    expect(await orderStatus(orderId)).toBe("paid");
  });
});

describe("duplicate event", () => {
  it("handles a resent event only once", async () => {
    await createOrder("cs_1");
    const body = checkoutEvent("evt_1", "checkout.session.completed", "cs_1");

    const first = await send(body);
    const second = await send(body);

    expect(first.body.result).toBe("processed");
    expect(second.status).toBe(200); // 200 so Stripe stops resending
    expect(second.body.result).toBe("duplicate");
    expect(await storedEvents()).toBe(1);
  });

  it("handles it only once even when copies arrive at the same moment", async () => {
    await createOrder("cs_1");
    const body = checkoutEvent("evt_1", "checkout.session.completed", "cs_1");

    const responses = await Promise.all(Array.from({ length: 5 }, () => send(body)));

    const results = responses.map((r) => r.body.result).sort();
    expect(results).toEqual(["duplicate", "duplicate", "duplicate", "duplicate", "processed"]);
    expect(await storedEvents()).toBe(1);
  });
});

describe("fake signature", () => {
  it("rejects an event signed with the wrong secret", async () => {
    const orderId = await createOrder("cs_1");

    const res = await send(checkoutEvent("evt_1", "checkout.session.completed", "cs_1"), "whsec_attacker");

    expect(res.status).toBe(400);
    expect(await orderStatus(orderId)).toBe("pending");
    expect(await storedEvents()).toBe(0);
  });

  it("rejects an event with no signature", async () => {
    const res = await request(app)
      .post("/webhook")
      .set("Content-Type", "application/json")
      .send(checkoutEvent("evt_1", "checkout.session.completed", "cs_1"));

    expect(res.status).toBe(400);
  });

  it("rejects a real signature on a changed body", async () => {
    const orderId = await createOrder("cs_1");
    const original = checkoutEvent("evt_1", "checkout.session.expired", "cs_1");
    const signature = stripe.webhooks.generateTestHeaderString({ payload: original, secret: WEBHOOK_SECRET });
    const tampered = original.replace("checkout.session.expired", "checkout.session.completed");

    const res = await request(app)
      .post("/webhook")
      .set("Content-Type", "application/json")
      .set("Stripe-Signature", signature)
      .send(tampered);

    expect(res.status).toBe(400);
    expect(await orderStatus(orderId)).toBe("pending");
  });
});

describe("late or out-of-order event", () => {
  it("does not let a late 'expired' event undo a payment", async () => {
    const orderId = await createOrder("cs_1");

    await send(checkoutEvent("evt_2", "checkout.session.completed", "cs_1"));
    const late = await send(checkoutEvent("evt_1", "checkout.session.expired", "cs_1"));

    expect(late.status).toBe(200);
    expect(await orderStatus(orderId)).toBe("paid");
  });
});

describe("our side fails", () => {
  it("answers 500, saves nothing, and succeeds when Stripe retries", async () => {
    const orderId = await createOrder("cs_1");
    const body = checkoutEvent("evt_1", "checkout.session.completed", "cs_1");

    // Make the order update fail, like a database problem would.
    await pool.query("ALTER TABLE orders ADD CONSTRAINT simulate_failure CHECK (status <> 'paid') NOT VALID");
    try {
      const failed = await send(body);
      expect(failed.status).toBe(500); // Stripe will retry
      expect(await storedEvents()).toBe(0); // event id NOT saved, so the retry is not seen as a duplicate
    } finally {
      await pool.query("ALTER TABLE orders DROP CONSTRAINT simulate_failure");
    }

    const retry = await send(body);
    expect(retry.body.result).toBe("processed");
    expect(await orderStatus(orderId)).toBe("paid");
  });
});

describe("creating an order", () => {
  it("creates a pending order linked to a Checkout Session", async () => {
    const res = await request(app).post("/orders").send({ amountCents: 2000, currency: "usd" });

    expect(res.status).toBe(201);
    const { rows } = await pool.query("SELECT status, checkout_session_id FROM orders WHERE id = $1", [res.body.orderId]);
    expect(rows[0].status).toBe("pending");
    expect(rows[0].checkout_session_id).toMatch(/^cs_/);
  });

  it("rejects a missing amount", async () => {
    const res = await request(app).post("/orders").send({ currency: "usd" });
    expect(res.status).toBe(400);
  });
});
