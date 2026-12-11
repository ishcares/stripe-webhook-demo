import type pg from "pg";
import type Stripe from "stripe";

export type HandleResult = "processed" | "duplicate";

// Which order status each Stripe event leads to. Events not listed here are
// still recorded (so they count as handled) but change nothing.
function targetStatus(event: Stripe.Event): "paid" | "failed" | null {
  switch (event.type) {
    case "checkout.session.completed":
      // Card payments are paid at this point. Slower methods (bank debits)
      // finish later with async_payment_succeeded / async_payment_failed.
      return event.data.object.payment_status === "paid" ? "paid" : null;
    case "checkout.session.async_payment_succeeded":
      return "paid";
    case "checkout.session.async_payment_failed":
    case "checkout.session.expired":
      return "failed";
    default:
      return null;
  }
}

// Records the event and updates the order in ONE transaction: either both
// happen or neither does. If anything throws, nothing is saved, the caller
// answers 500, and Stripe sends the event again later, so it is never lost.
export async function handleEvent(pool: pg.Pool, event: Stripe.Event): Promise<HandleResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Duplicate guard. If this event id is already stored, the primary key
    // stops the insert and rowCount is 0. A copy arriving at the same moment
    // waits here until the first copy commits, then also gets rowCount 0.
    const inserted = await client.query(
      `INSERT INTO processed_events (event_id, event_type)
       VALUES ($1, $2)
       ON CONFLICT (event_id) DO NOTHING`,
      [event.id, event.type],
    );
    if (inserted.rowCount === 0) {
      await client.query("ROLLBACK");
      return "duplicate";
    }

    const status = targetStatus(event);
    if (status !== null && event.type.startsWith("checkout.session.")) {
      const session = event.data.object as Stripe.Checkout.Session;
      await client.query(
        `UPDATE orders
            SET status = $1, updated_at = now()
          WHERE checkout_session_id = $2
            AND status = 'pending'
        `,
        [status, session.id],
      );
    }

    await client.query("COMMIT");
    return "processed";
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

//The whole file in one sentence: borrow a connection → start a transaction → save the event ID (stop if it's a duplicate) → work out the new status → update the order only if it's still pending → commit → return the connection.