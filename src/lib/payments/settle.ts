import { supabaseAdmin } from "@/lib/supabase/server";
import { verifyPayment } from "@/lib/payments/paystack";
import { emailOrderUpdate } from "@/lib/email/notify";

export type SettledOrder = { id: string; access_token: string };

/**
 * Looks up the order for a Paystack reference, re-verifies the transaction
 * with Paystack's API and records the result. Used by both the customer's
 * return redirect and the webhook, so whichever arrives first marks the order
 * paid and the other is a no-op. Neither the redirect nor the webhook body is
 * trusted: the order is paid only when status, currency AND amount match.
 */
export async function settlePayment(reference: string): Promise<SettledOrder | null> {
  const admin = supabaseAdmin();
  const { data: order } = await admin
    .from("orders")
    .select("id, access_token, subtotal_ngn, payment_status")
    .eq("payment_reference", reference)
    .maybeSingle();
  if (!order) return null;
  if (order.payment_status === "paid") return order;

  try {
    const tx = await verifyPayment(reference);
    const paid = tx.status === "success" && tx.currency === "NGN" && tx.amount === Number(order.subtotal_ngn) * 100;
    // Only a definite outcome changes the order; "ongoing"/"pending" leaves it as is.
    const update = paid
      ? { payment_status: "paid", paid_at: tx.paid_at ?? new Date().toISOString() }
      : tx.status === "abandoned"
        ? { payment_status: "unpaid" }
        : tx.status === "failed" || tx.status === "reversed" || tx.status === "success"
          ? { payment_status: "failed" }
          : null;
    if (update) {
      const { data: changed } = await admin.from("orders").update(update).eq("id", order.id).neq("payment_status", "paid").select("id");
      // "payment received" email — only by the request that actually marked it paid
      if (paid && changed?.length) await emailOrderUpdate(order.id, "paid");
    }
  } catch {
    // Verification couldn't run (network etc.): leave it as is; the webhook or staff can settle it later.
  }
  return order;
}
