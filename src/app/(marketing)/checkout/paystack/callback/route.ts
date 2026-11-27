import { NextResponse, type NextRequest } from "next/server";
import { settlePayment } from "@/lib/payments/settle";

/**
 * Paystack sends the customer back here after paying. The redirect proves
 * nothing on its own: settlePayment re-verifies with Paystack before marking
 * the order paid. The webhook (/api/paystack/webhook) covers customers who
 * close the tab before coming back.
 */
export async function GET(request: NextRequest) {
  const reference = request.nextUrl.searchParams.get("reference") ?? request.nextUrl.searchParams.get("trxref");
  if (!reference || reference.length > 100) return NextResponse.redirect(new URL("/cart", request.url));

  const order = await settlePayment(reference);
  if (!order) return NextResponse.redirect(new URL("/cart", request.url));
  return NextResponse.redirect(new URL(`/checkout/complete?order=${order.id}&token=${order.access_token}`, request.url));
}
