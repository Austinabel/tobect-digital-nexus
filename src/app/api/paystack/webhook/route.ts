import { createHmac, timingSafeEqual } from "node:crypto";
import { settlePayment } from "@/lib/payments/settle";

/**
 * Paystack webhook — set this URL in Paystack → Settings → API Keys &
 * Webhooks: https://www.tobecat.com/api/paystack/webhook
 *
 * Paystack signs the raw body with HMAC-SHA512 using the secret key. Anything
 * unsigned or wrongly signed is rejected. Even a valid event is not taken at
 * its word: settlePayment re-verifies the transaction with Paystack's API.
 */
export async function POST(request: Request) {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret) return new Response("Payments not configured", { status: 503 });

  const body = await request.text();
  const given = request.headers.get("x-paystack-signature") ?? "";
  const expected = createHmac("sha512", secret).update(body).digest("hex");
  const ok = given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  if (!ok) return new Response("Invalid signature", { status: 401 });

  let event: { event?: string; data?: { reference?: unknown } };
  try {
    event = JSON.parse(body);
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }

  const reference = event.data?.reference;
  if (event.event === "charge.success" && typeof reference === "string" && reference.length <= 100) {
    await settlePayment(reference);
  }
  // Always acknowledge a correctly signed event, or Paystack keeps retrying.
  return new Response("ok");
}
