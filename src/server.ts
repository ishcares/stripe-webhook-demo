import { createApp } from "./app.js";
import { createPool, migrate } from "./db.js";
import { createStripe } from "./stripe.js";

const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
if (!webhookSecret) throw new Error("STRIPE_WEBHOOK_SECRET is not set");

const pool = createPool();
await migrate(pool);

const app = createApp({ pool, stripe: createStripe(), webhookSecret });
const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => console.log(`Listening on http://localhost:${port}`));
