/**
 * Refreshing products that were already imported from Jiji. Pure and
 * unit-tested (jiji-refresh.test.ts); the server action supplies the shop's
 * current values and the freshly read Jiji listing.
 *
 * Rules (staff edits on the site are respected):
 * - the price follows Jiji whenever it differs;
 * - the description is offered when Jiji's text differs (staff choose);
 * - brand and product details are only filled where the shop has none —
 *   a value staff typed is never overwritten.
 */
export interface ShopSnapshot {
  price: number;
  description: string | null;
  brand: string | null;
  attributes: Record<string, string>;
}

export interface JijiChanges {
  price?: { from: number; to: number };
  /** Jiji's description, when it differs from the shop's */
  description?: string;
  brand?: string;
  details?: { key: string; label: string; value: string }[];
}

const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

export function jijiChanges(shop: ShopSnapshot, jiji: Record<string, string>, detailFields: { key: string; label: string }[]): JijiChanges {
  const out: JijiChanges = {};
  const to = Number(jiji.price);
  if (Number.isInteger(to) && to > 0 && to !== Number(shop.price)) out.price = { from: Number(shop.price), to };
  const desc = norm(jiji.description);
  if (desc && desc !== norm(shop.description)) out.description = (jiji.description ?? "").trim().slice(0, 4000);
  if (!norm(shop.brand) && norm(jiji.brand)) out.brand = norm(jiji.brand);
  const details = detailFields
    .filter((f) => !norm(shop.attributes?.[f.key]) && norm(jiji[`attr_${f.key}`]))
    .map((f) => ({ key: f.key, label: f.label, value: norm(jiji[`attr_${f.key}`]) }));
  if (details.length) out.details = details;
  return out;
}

export const hasChanges = (c: JijiChanges) => Boolean(c.price || c.description || c.brand || c.details?.length);
