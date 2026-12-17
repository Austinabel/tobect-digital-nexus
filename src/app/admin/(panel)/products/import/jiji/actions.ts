"use server";

import { revalidatePath } from "next/cache";
import { supabaseAdmin } from "@/lib/supabase/server";
import { requirePermission } from "@/lib/admin/auth";
import { logActivity } from "@/lib/admin/activity";
import { hasChanges, jijiChanges, type JijiChanges } from "@/lib/admin/jiji-refresh";
import { formatNaira } from "@/lib/data/products";
import { findDuplicates, type DuplicateMatch } from "@/lib/admin/product-dedupe";
import { classifyJijiLink, isServiceListing, listingLinksOnSellerPage, listingToFields, parseJijiListing } from "@/lib/admin/jiji-import";
import { chipsFromAttributes, cleanFieldValue, fieldsFor, productTypeFor } from "@/lib/shop/product-fields";
import { existingProducts } from "../../data";

const UA = "Mozilla/5.0 (compatible; ShopListingImporter/1.0)";
const MAX_PAGE_BYTES = 3 * 1024 * 1024;
/** Listings read per call — each is fetched one after another, with a pause, so Jiji isn't flooded. */
const MAX_PER_CALL = 5;
const PAUSE_MS = 700;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Fetch a page from jiji.ng only (the address is checked here, and on every
 * redirect), with a time and size limit. Jiji answers fast requests with an
 * empty page, so an empty or refused answer is retried after a pause.
 */
async function fetchJiji(raw: string): Promise<{ html: string } | { error: string }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(1500 * attempt);
    let url = raw;
    let res: Response | null = null;
    try {
      for (let hop = 0; hop < 3; hop++) {
        const u = new URL(url);
        if (u.protocol !== "https:" || !["jiji.ng", "www.jiji.ng"].includes(u.hostname)) return { error: "Only jiji.ng pages can be read." };
        res = await fetch(u, { redirect: "manual", signal: AbortSignal.timeout(15_000), headers: { "user-agent": UA, accept: "text/html" } });
        if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
          url = new URL(res.headers.get("location")!, u).toString();
          continue;
        }
        break;
      }
    } catch {
      continue;
    }
    if (!res) continue;
    if (res.status === 404 || res.status === 410) return { error: "This listing no longer exists on Jiji." };
    if (!res.ok) continue;
    const reader = res.body?.getReader();
    if (!reader) continue;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_PAGE_BYTES) {
        await reader.cancel();
        return { error: "The Jiji page was unexpectedly large." };
      }
      chunks.push(value);
    }
    const html = Buffer.concat(chunks).toString("utf8");
    if (html.length > 2000) return { html };
  }
  return { error: "Jiji didn't answer — try again in a minute." };
}

/** One page (20 listings) of a Jiji seller's shop. */
export async function readJijiSellerPage(sellerUrl: string, page: number): Promise<{ links: string[] } | { error: string }> {
  await requirePermission("products.manage");
  const link = classifyJijiLink(String(sellerUrl));
  if (!link || link.kind !== "seller") return { error: "That isn't a Jiji seller page." };
  const n = Math.max(1, Math.min(50, Math.floor(Number(page)) || 1));
  const got = await fetchJiji(`${link.url}?page=${n}`);
  if ("error" in got) return got;
  return { links: listingLinksOnSellerPage(got.html) };
}

export type JijiRowStatus = "ready" | "possible-duplicate" | "duplicate" | "update" | "up-to-date" | "service" | "unreadable";

/** A product already in the shop that this advert can refresh. */
export interface JijiUpdate {
  slug: string;
  name: string;
  published: boolean;
  changes: JijiChanges;
}

export interface JijiRow {
  url: string;
  status: JijiRowStatus;
  title: string;
  price: number;
  imageUrls: string[];
  fields: Record<string, string>;
  /** product type guessed from the title (null = staff choose the category) */
  typeId: string | null;
  message?: string;
  duplicateOf?: DuplicateMatch;
  /** set for "update" / "up-to-date" rows, and for possible duplicates (staff may confirm it's the same product) */
  update?: JijiUpdate;
}

type ShopRow = { slug: string; name: string; published: boolean; deleted_at: string | null; price_ngn: number; description: string | null; brand: string | null; attributes: Record<string, string> | null; category_slug: string; jiji_url: string | null };
const SHOP_COLUMNS = "slug, name, published, deleted_at, price_ngn, description, brand, attributes, category_slug, jiji_url";

/** Read up to 5 listings and turn each into product fields, checked against the shop for duplicates. */
export async function readJijiListings(urls: string[]): Promise<JijiRow[]> {
  await requirePermission("products.manage");
  const admin = supabaseAdmin();
  const [{ data: cats }, { data: brandRows }, existing] = await Promise.all([
    admin.from("categories").select("slug, name, parent_slug").order("sort_order"),
    admin.from("products").select("brand").not("brand", "is", null),
    existingProducts(),
  ]);
  const categories = (cats ?? []).map((c) => ({ slug: c.slug, name: c.name, parent: c.parent_slug }));
  const shopBrands = [...new Set((brandRows ?? []).map((b) => String(b.brand)).filter(Boolean))];
  const typeOf = (slug: string, parent: string | null) => productTypeFor(slug, parent).id;

  const parentOf = (slug: string) => categories.find((c) => c.slug === slug)?.parent ?? null;
  const list = (Array.isArray(urls) ? urls : []).slice(0, MAX_PER_CALL);

  // products already linked to these adverts (set when imported or refreshed)
  const linkUrls = list.map((u) => classifyJijiLink(String(u))).flatMap((l) => (l?.kind === "listing" ? [l.url] : []));
  const { data: linked } = linkUrls.length ? await admin.from("products").select(SHOP_COLUMNS).in("jiji_url", linkUrls) : { data: [] };
  const shopCache = new Map<string, ShopRow>(((linked ?? []) as ShopRow[]).map((p) => [p.slug, p]));
  const shopRow = async (slug: string) => {
    if (!shopCache.has(slug)) {
      const { data } = await admin.from("products").select(SHOP_COLUMNS).eq("slug", slug).maybeSingle();
      if (data) shopCache.set(slug, data as ShopRow);
    }
    return shopCache.get(slug) ?? null;
  };
  const updateFor = (p: ShopRow, fields: Record<string, string>): JijiUpdate => ({
    slug: p.slug,
    name: p.name,
    published: p.published,
    changes: jijiChanges(
      { price: Number(p.price_ngn), description: p.description, brand: p.brand, attributes: p.attributes ?? {} },
      fields,
      fieldsFor(p.category_slug, parentOf(p.category_slug)),
    ),
  });

  const rows: JijiRow[] = [];
  for (const [i, raw] of list.entries()) {
    const link = classifyJijiLink(String(raw));
    const base = { url: String(raw).slice(0, 300), title: "", price: 0, imageUrls: [], fields: {}, typeId: null };
    if (!link || link.kind !== "listing") {
      rows.push({ ...base, status: "unreadable", message: "Not a Jiji listing link." });
      continue;
    }
    if (i) await sleep(PAUSE_MS);
    const got = await fetchJiji(link.url);
    if ("error" in got) {
      rows.push({ ...base, url: link.url, status: "unreadable", message: got.error });
      continue;
    }
    const listing = parseJijiListing(got.html, link.url);
    if (!listing) {
      rows.push({ ...base, url: link.url, status: "unreadable", message: "Couldn't read this listing — it may have been closed." });
      continue;
    }
    const draft = listingToFields(listing, { categories, typeOf, shopBrands });
    const row: JijiRow = { url: link.url, status: "ready", title: listing.title, price: listing.price, imageUrls: draft.imageUrls, fields: draft.fields, typeId: draft.typeId };
    if (isServiceListing(listing)) {
      rows.push({ ...row, status: "service", message: "A services advert, not a product — skipped." });
      continue;
    }
    // Already in the shop? First the product linked to this exact advert, then a certain name match.
    const byLink = [...shopCache.values()].find((p) => p.jiji_url === link.url && !p.deleted_at);
    const dupes = findDuplicates({ name: draft.fields.name, brand: draft.fields.brand }, existing);
    const certain = dupes.find((d) => d.strength === "certain");
    const match = byLink ?? (certain && !certain.deleted ? await shopRow(certain.slug) : null);
    if (match) {
      const update = updateFor(match, draft.fields);
      const same = !hasChanges(update.changes);
      rows.push({ ...row, status: same ? "up-to-date" : "update", update, message: same ? `In the shop as “${match.name}” — already matches Jiji.` : `In the shop as “${match.name}” — Jiji has changes.` });
    } else if (certain) rows.push({ ...row, status: "duplicate", duplicateOf: certain, message: `Already in the shop as “${certain.name}” (in the trash).` });
    else if (dupes[0]) {
      const p = dupes[0].deleted ? null : await shopRow(dupes[0].slug);
      rows.push({ ...row, status: "possible-duplicate", duplicateOf: dupes[0], update: p ? updateFor(p, draft.fields) : undefined, message: `Looks like “${dupes[0].name}” already in the shop.` });
    } else rows.push(row);
  }
  return rows;
}

export interface JijiUpdateRequest {
  slug: string;
  /** the Jiji advert — remembered on the product so later refreshes match it exactly */
  url: string;
  price?: number;
  description?: string;
  brand?: string;
  details?: Record<string, string>;
}

export interface JijiUpdateResult {
  slug: string;
  ok: boolean;
  message: string;
}

/**
 * Apply the changes staff ticked. Every value is checked again here: the
 * price must be a whole naira amount, details must belong to the product's
 * type and pass its rules, and brand/details only fill blanks.
 */
export async function applyJijiUpdates(items: JijiUpdateRequest[]): Promise<JijiUpdateResult[]> {
  const actor = await requirePermission("products.manage");
  const admin = supabaseAdmin();
  const { data: cats } = await admin.from("categories").select("slug, parent_slug");
  const parentOf = (slug: string) => (cats ?? []).find((c) => c.slug === slug)?.parent_slug ?? null;
  const results: JijiUpdateResult[] = [];

  for (const item of (Array.isArray(items) ? items : []).slice(0, 25)) {
    const slug = String(item?.slug ?? "").slice(0, 100);
    const { data: p } = await admin.from("products").select("slug, name, price_ngn, compare_at_price_ngn, brand, attributes, specs, category_slug, deleted_at").eq("slug", slug).maybeSingle();
    if (!p || p.deleted_at) {
      results.push({ slug, ok: false, message: "That product isn't in the shop any more." });
      continue;
    }
    const patch: Record<string, unknown> = {};
    const notes: string[] = [];

    if (item.price !== undefined) {
      const price = Number(item.price);
      if (!Number.isInteger(price) || price <= 0 || price > 10_000_000_000) {
        results.push({ slug, ok: false, message: "The Jiji price isn't a valid amount." });
        continue;
      }
      if (price !== Number(p.price_ngn)) {
        patch.price_ngn = price;
        // a "was" price must stay above the current price, or it would advertise a fake discount
        if (p.compare_at_price_ngn !== null && Number(p.compare_at_price_ngn) <= price) patch.compare_at_price_ngn = null;
        notes.push(`price ${formatNaira(Number(p.price_ngn))} → ${formatNaira(price)}`);
      }
    }
    if (typeof item.description === "string" && item.description.trim()) {
      patch.description = item.description.trim().slice(0, 4000);
      notes.push("description");
    }
    if (typeof item.brand === "string" && item.brand.trim() && !p.brand) {
      patch.brand = item.brand.trim().slice(0, 60);
      notes.push("brand");
    }
    if (item.details && typeof item.details === "object") {
      const fields = fieldsFor(p.category_slug, parentOf(p.category_slug));
      const before = (p.attributes ?? {}) as Record<string, string>;
      const attrs = { ...before };
      for (const f of fields) {
        if (attrs[f.key] || typeof item.details[f.key] !== "string") continue;
        const { value, error } = cleanFieldValue(f, item.details[f.key]);
        if (value && !error) attrs[f.key] = value;
      }
      const added = Object.keys(attrs).length - Object.keys(before).length;
      if (added > 0) {
        patch.attributes = attrs;
        // the card chips were built from the details (not typed by staff) → rebuild them
        const auto = chipsFromAttributes(fields, before);
        const specs = (p.specs ?? []) as string[];
        if (!specs.length || (specs.length === auto.length && specs.every((s, i) => s === auto[i]))) patch.specs = chipsFromAttributes(fields, attrs);
        notes.push(`${added} detail${added > 1 ? "s" : ""}`);
      }
    }
    const link = classifyJijiLink(String(item.url ?? ""));
    if (link?.kind === "listing") patch.jiji_url = link.url;

    if (!notes.length && !patch.jiji_url) {
      results.push({ slug, ok: true, message: "Nothing to change." });
      continue;
    }
    const { error } = await admin.from("products").update({ ...patch, updated_by: actor.userId, updated_at: new Date().toISOString() }).eq("slug", slug);
    if (error) {
      results.push({ slug, ok: false, message: `Couldn't save (${error.message}).` });
      continue;
    }
    if (notes.length) await logActivity(actor, { action: "product.update", entityType: "product", entityId: slug, summary: `Refreshed ${p.name} from Jiji: ${notes.join(", ")}` });
    results.push({ slug, ok: true, message: notes.length ? `Updated ${notes.join(", ")}.` : "Linked to the Jiji advert." });
  }
  if (results.some((r) => r.ok)) {
    revalidatePath("/", "layout");
    revalidatePath("/admin/products");
  }
  return results;
}
