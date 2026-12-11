import Stripe from "stripe";

// STRIPE_API_BASE lets the app talk to stripe-mock (http://localhost:12111)
// instead of the real Stripe API, e.g. in tests or local demos.
export function createStripe(
  secretKey = process.env.STRIPE_SECRET_KEY,
  apiBase = process.env.STRIPE_API_BASE,
): Stripe {
  if (!secretKey) throw new Error("STRIPE_SECRET_KEY is not set");
  if (!apiBase) return new Stripe(secretKey);
  const url = new URL(apiBase);
  return new Stripe(secretKey, {
    host: url.hostname,
    port: url.port,
    protocol: url.protocol === "http:" ? "http" : "https",
  });
}
