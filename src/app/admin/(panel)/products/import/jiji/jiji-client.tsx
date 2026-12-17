"use client";

import Link from "next/link";
import { useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { buttonClass, ghostButtonClass, inputClass } from "@/components/admin/admin-ui";
import { formatNaira } from "@/lib/data/products";
import { detailsFromTitle, jijiLinksIn } from "@/lib/admin/jiji-import";
import { PRODUCT_TYPES, productTypeFor } from "@/lib/shop/product-fields";
import { importBatch, type BatchResult } from "../actions";
import { applyJijiUpdates, readJijiListings, readJijiSellerPage, type JijiRow, type JijiUpdateRequest, type JijiUpdateResult } from "./actions";

type Category = { slug: string; name: string; parent: string | null };

/** A listing in the review list, with the staff's choices. */
interface Item extends JijiRow {
  key: number;
  include: boolean;
  category: string;
  priceText: string;
  /** another listing in this import has the same title */
  repeatOf?: string;
  /** a possible duplicate the staff confirmed is the same product → refresh it instead */
  sameProduct?: boolean;
  /** which Jiji changes to apply to the shop product */
  apply: { price: boolean; description: boolean; brand: boolean; details: boolean };
}

const READ_BATCH = 5;
const IMPORT_BATCH = 3;
const MAX_SELLER_PAGES = 30;

const BADGE: Record<string, { label: string; cls: string }> = {
  ready: { label: "Ready", cls: "bg-[#e6f6ec] text-[#17733b]" },
  "needs-category": { label: "Choose a category", cls: "bg-gold/25 text-ink" },
  "needs-price": { label: "Add a price", cls: "bg-gold/25 text-ink" },
  "possible-duplicate": { label: "Possibly in shop", cls: "bg-gold/25 text-ink" },
  update: { label: "Changed on Jiji", cls: "bg-blue/10 text-blue" },
  "up-to-date": { label: "Up to date", cls: "bg-field text-slate" },
  duplicate: { label: "Already in shop", cls: "bg-field text-slate" },
  repeat: { label: "Repeated advert", cls: "bg-field text-slate" },
  service: { label: "Not a product", cls: "bg-field text-slate" },
  unreadable: { label: "Couldn't read", cls: "bg-red/10 text-red-dark" },
};

function stateOf(it: Item): keyof typeof BADGE {
  if (it.status === "update" || it.status === "up-to-date") return it.status;
  if (it.status === "possible-duplicate" && it.sameProduct && it.update) return Object.keys(it.update.changes).length ? "update" : "up-to-date";
  if (it.status === "unreadable" || it.status === "service" || it.status === "duplicate") return it.status;
  if (it.repeatOf) return "repeat";
  if (!it.category) return "needs-category";
  if (!(Number(it.priceText.replace(/[,\s₦]/g, "")) > 0)) return "needs-price";
  return it.status === "possible-duplicate" ? "possible-duplicate" : "ready";
}
const importable = (it: Item) => ["ready", "possible-duplicate", "update"].includes(stateOf(it));
const isUpdate = (it: Item) => stateOf(it) === "update";
/** at least one of the row's changes is ticked */
const anyApplied = (it: Item) => {
  const c = it.update?.changes ?? {};
  return Boolean((c.price && it.apply.price) || (c.description && it.apply.description) || (c.brand && it.apply.brand) || (c.details?.length && it.apply.details));
};

/** Details shown under the title, e.g. "48 V · 15 kWh · Lithium". */
function detailSummary(fields: Record<string, string>, category: string, categories: Category[]): string {
  const c = categories.find((x) => x.slug === category);
  const type = productTypeFor(category, c?.parent);
  return type.fields
    .filter((f) => fields[`attr_${f.key}`])
    .map((f) => `${fields[`attr_${f.key}`]}${f.kind === "number" && f.unit ? ` ${f.unit}` : ""}`)
    .join(" · ");
}

export function JijiImportClient({ categories, canAddImages }: { categories: Category[]; canAddImages: boolean }) {
  const [text, setText] = useState("");
  const [publish, setPublish] = useState(false);
  const [items, setItems] = useState<Item[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "import" | "attention" | "skip">("all");
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [results, setResults] = useState<BatchResult[] | null>(null);
  const [updated, setUpdated] = useState<(JijiUpdateResult & { name: string })[]>([]);
  const stop = useRef(false);

  const typeOfCategory = (slug: string) => productTypeFor(slug, categories.find((c) => c.slug === slug)?.parent).id;

  /* ---------------- step 1: find & read listings ---------------- */
  const find = async () => {
    setError(null);
    const { links, ignored } = jijiLinksIn(text);
    if (!links.length) {
      setError(ignored.length ? "Those aren't Jiji links. Open your advert (or your shop page) on jiji.ng and copy the address." : "Paste at least one Jiji link.");
      return;
    }
    stop.current = false;
    setItems([]);
    setResults(null);
    const urls: string[] = [];
    try {
      for (const l of links) {
        if (l.kind === "listing") {
          if (!urls.includes(l.url)) urls.push(l.url);
          continue;
        }
        for (let page = 1; page <= MAX_SELLER_PAGES && !stop.current; page++) {
          setBusy(`Reading your Jiji shop… page ${page} (${urls.length} adverts so far)`);
          const got = await readJijiSellerPage(l.url, page);
          if ("error" in got) {
            if (page === 1) throw new Error(got.error);
            break;
          }
          const fresh = got.links.filter((u) => !urls.includes(u));
          if (!fresh.length) break;
          urls.push(...fresh);
        }
      }
      const read: Item[] = [];
      for (let i = 0; i < urls.length && !stop.current; i += READ_BATCH) {
        setBusy(`Reading adverts… ${Math.min(i + READ_BATCH, urls.length)} of ${urls.length}`);
        const rows = await readJijiListings(urls.slice(i, i + READ_BATCH));
        for (const r of rows) {
          const seen = read.find((x) => x.title && x.title.toLowerCase() === r.title.toLowerCase());
          const it: Item = {
            ...r,
            key: read.length,
            category: r.fields.category ?? "",
            priceText: r.price ? String(r.price) : "",
            include: false,
            repeatOf: r.update ? undefined : seen?.title,
            apply: { price: true, description: true, brand: true, details: true },
          };
          it.include = stateOf(it) === "ready" || stateOf(it) === "update";
          read.push(it);
        }
        setItems([...read]);
      }
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "Couldn't reach Jiji — check the link and try again.");
    } finally {
      setBusy(null);
    }
  };

  const update = (key: number, change: (it: Item) => Partial<Item>) =>
    setItems((list) =>
      list.map((it) => {
        if (it.key !== key) return it;
        const next = { ...it, ...change(it) };
        const wasOk = importable(it);
        // fixing a row (category / price) ticks it; breaking one unticks it
        if (importable(next) !== wasOk || next.sameProduct !== it.sameProduct) next.include = importable(next) && stateOf(next) !== "possible-duplicate";
        return next;
      }),
    );

  const changeCategory = (it: Item, slug: string): Partial<Item> => {
    // details belong to the product type: read them again from the title for the new category
    const kept = Object.fromEntries(Object.entries(it.fields).filter(([k]) => !k.startsWith("attr_") && k !== "inv_battery_v"));
    const cond = it.fields.attr_condition;
    const fields = { ...kept, category: slug, ...(slug ? detailsFromTitle(typeOfCategory(slug), it.title) : {}), ...(cond ? { attr_condition: cond } : {}) };
    return { category: slug, fields };
  };

  /* ---------------- step 2: import ---------------- */
  const chosen = items.filter((it) => it.include && importable(it) && (!isUpdate(it) || anyApplied(it)));
  const toAdd = chosen.filter((it) => !isUpdate(it));
  const toUpdate = chosen.filter(isUpdate);
  const run = async () => {
    if (!chosen.length) return;
    setProgress({ done: 0, total: chosen.length });
    const all: BatchResult[] = [];
    const refreshed: (JijiUpdateResult & { name: string })[] = [];
    let done = 0;

    // refresh products already in the shop
    const request = (it: Item): JijiUpdateRequest => {
      const c = it.update!.changes;
      return {
        slug: it.update!.slug,
        url: it.url,
        price: c.price && it.apply.price ? c.price.to : undefined,
        description: c.description && it.apply.description ? c.description : undefined,
        brand: c.brand && it.apply.brand ? c.brand : undefined,
        details: c.details && it.apply.details ? Object.fromEntries(c.details.map((d) => [d.key, d.value])) : undefined,
      };
    };
    for (let i = 0; i < toUpdate.length; i += 10) {
      const slice = toUpdate.slice(i, i + 10);
      try {
        const res = await applyJijiUpdates(slice.map(request));
        refreshed.push(...res.map((r) => ({ ...r, name: slice.find((it) => it.update!.slug === r.slug)?.update?.name ?? r.slug })));
      } catch {
        refreshed.push(...slice.map((it) => ({ slug: it.update!.slug, name: it.update!.name, ok: false, message: "Connection problem — not updated. Run it again." })));
      }
      done += slice.length;
      setProgress({ done, total: chosen.length });
    }
    setUpdated(refreshed);
    const payload = (it: Item) => ({
      line: it.key + 1,
      fields: { ...it.fields, category: it.category, price: it.priceText.replace(/[,\s₦]/g, ""), published: publish ? "on" : "" },
      imageUrls: canAddImages ? it.imageUrls : [],
      jijiUrl: it.url,
    });
    // possible duplicates were ticked one by one, so the server is told to let those through
    const groups = [toAdd.filter((it) => it.status !== "possible-duplicate"), toAdd.filter((it) => it.status === "possible-duplicate")];
    for (const [g, group] of groups.entries()) {
      for (let i = 0; i < group.length; i += IMPORT_BATCH) {
        const slice = group.slice(i, i + IMPORT_BATCH);
        try {
          all.push(...(await importBatch(slice.map(payload), { includePossible: g === 1 })));
        } catch {
          all.push(...slice.map((it) => ({ line: it.key + 1, name: it.title, status: "failed" as const, message: "Connection problem — not imported. Run the import again; products already added are skipped.", imageNotes: [] })));
        }
        done += slice.length;
        setProgress({ done, total: chosen.length });
      }
    }
    setResults(all);
    setProgress(null);
  };

  const counts = useMemo(() => {
    const c = { all: items.length, import: 0, attention: 0, skip: 0 };
    for (const it of items) {
      const s = stateOf(it);
      if (chosen.includes(it)) c.import++;
      else if (s === "needs-category" || s === "needs-price" || s === "possible-duplicate") c.attention++;
      else c.skip++;
    }
    return c;
  }, [items, chosen]);
  const shown = items.filter((it) => {
    if (filter === "all") return true;
    const s = stateOf(it);
    if (filter === "import") return chosen.includes(it);
    if (filter === "attention") return !chosen.includes(it) && (s === "needs-category" || s === "needs-price" || s === "possible-duplicate");
    return !chosen.includes(it) && !(s === "needs-category" || s === "needs-price" || s === "possible-duplicate");
  });

  /* ---------------- results ---------------- */
  if (results) {
    const ok = results.filter((r) => r.status === "imported");
    const refreshedOk = updated.filter((r) => r.ok);
    return (
      <div className="space-y-4">
        <div role="status" className="rounded-2xl border border-[#bfe4cd] bg-[#effaf3] p-5">
          <p className="font-heading text-[1.1rem] font-bold text-[#17733b]">
            {[ok.length || !refreshedOk.length ? `${ok.length} product${ok.length === 1 ? "" : "s"} imported` : "", refreshedOk.length ? `${refreshedOk.length} updated` : ""].filter(Boolean).join(" · ")} from Jiji
          </p>
          <p className="text-[0.86rem] text-ink">
            {results.length - ok.length > 0 && `${results.length - ok.length} not imported (see below). `}
            {updated.length - refreshedOk.length > 0 && `${updated.length - refreshedOk.length} not updated (see below). `}
            {ok.length > 0 && (publish ? "New products are live in the shop." : "New products were saved as drafts — open each one, check the details, then switch it live.")}
            {refreshedOk.length > 0 && " Updated products keep their live/draft status."}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Link href={publish ? "/admin/products" : "/admin/products?status=draft"} className={buttonClass}>
              View products
            </Link>
            <button type="button" onClick={() => { setResults(null); setUpdated([]); setItems([]); }} className={ghostButtonClass}>
              Import more
            </button>
          </div>
        </div>
        <ul className="divide-y divide-hair rounded-2xl border border-hair bg-white">
          {updated.map((r) => (
            <li key={`u-${r.slug}`} className="px-4 py-2.5 text-[0.86rem]">
              <Link href={`/admin/products/${r.slug}`} className="font-semibold text-blue hover:underline">
                {r.name}
              </Link>
              <span className={cn("ml-2", r.ok ? "text-[#17733b]" : "text-red-dark")}>{r.message}</span>
            </li>
          ))}
          {results.map((r) => (
            <li key={`${r.line}-${r.slug ?? r.name}`} className="px-4 py-2.5 text-[0.86rem]">
              {r.slug ? (
                <Link href={`/admin/products/${r.slug}`} className="font-semibold text-blue hover:underline">
                  {r.name}
                </Link>
              ) : (
                <span className="font-semibold text-ink">{r.name || "—"}</span>
              )}
              <span className={cn("ml-2", r.status === "imported" ? "text-[#17733b]" : r.status === "failed" ? "text-red-dark" : "text-slate")}>{r.message}</span>
              {r.imageNotes.map((n) => (
                <span key={n} className="block text-[0.76rem] text-[#8a5a00]">
                  Photo: {n}
                </span>
              ))}
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* ---------------- paste links ---------------- */}
      <section className="rounded-2xl border border-hair bg-white p-4 sm:p-5">
        <h2 className="font-heading text-[1rem] font-bold text-ink">1. Paste your Jiji links</h2>
        <p className="mt-1 text-[0.86rem] text-slate">
          One advert per line, or your <strong>shop page</strong> link (on Jiji: open your profile → Share) to bring in all your adverts.
        </p>
        <label htmlFor="jiji-links" className="sr-only">
          Jiji links
        </label>
        <textarea
          id="jiji-links"
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={4}
          placeholder={"https://jiji.ng/lagos/power-equipments/…html\nhttps://jiji.ng/sellerpage-…"}
          className={cn(inputClass, "mt-3 h-auto py-2.5 font-mono text-[14px] sm:text-[0.82rem]")}
        />
        <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-center">
          <label className="flex items-center gap-2 text-[0.86rem] font-semibold text-ink">
            <input type="checkbox" checked={publish} onChange={(e) => setPublish(e.target.checked)} className="size-5 accent-[var(--color-blue)]" />
            Make them live straight away
          </label>
          {busy ? (
            <button type="button" onClick={() => (stop.current = true)} className={cn(ghostButtonClass, "h-11 sm:ml-auto")}>
              Stop
            </button>
          ) : (
            <button type="button" onClick={find} disabled={!text.trim()} className={cn(buttonClass, "h-11 sm:ml-auto")}>
              Find products
            </button>
          )}
        </div>
        <p className="mt-2 text-[0.76rem] text-slate">Unticked = saved as drafts so you can check them first. Only import your own adverts and photos.</p>
        {!canAddImages && <p className="mt-1 text-[0.76rem] text-[#8a5a00]">Your role can&rsquo;t add images to the media library, so photos will be skipped.</p>}
        {busy && (
          <p role="status" aria-live="polite" className="mt-3 flex items-center gap-2 text-[0.86rem] font-semibold text-blue">
            <span className="size-4 animate-spin rounded-full border-2 border-blue/30 border-t-blue" aria-hidden />
            {busy}
          </p>
        )}
        {error && (
          <p role="alert" className="mt-3 rounded-xl border border-red/30 bg-red/5 px-4 py-3 text-[0.86rem] text-red-dark">
            {error}
          </p>
        )}
      </section>

      {/* ---------------- review ---------------- */}
      {items.length > 0 && (
        <section className="rounded-2xl border border-hair bg-white p-3 sm:p-5">
          <h2 className="px-1 font-heading text-[1rem] font-bold text-ink">2. Check and import</h2>
          <p className="mt-1 px-1 text-[0.82rem] text-slate">New adverts: change a category or price if needed. Adverts already in your shop show what changed on Jiji — untick anything you don&rsquo;t want copied. Prices follow Jiji; details you typed on the site are never overwritten.</p>
          <nav aria-label="Filter adverts" className="mt-3 flex gap-1.5 overflow-x-auto px-1 pb-1">
            {(
              [
                ["all", "All"],
                ["import", "To import"],
                ["attention", "Needs you"],
                ["skip", "Skipped"],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setFilter(k)}
                aria-pressed={filter === k}
                className={cn("h-9 shrink-0 rounded-full border px-3.5 text-[0.82rem] font-semibold", filter === k ? "border-blue bg-blue text-white" : "border-hair bg-white text-slate hover:border-blue")}
              >
                {label} · {counts[k]}
              </button>
            ))}
          </nav>

          <ul className="mt-2 divide-y divide-hair">
            {shown.map((it) => {
              const s = stateOf(it);
              const canPick = importable(it);
              const summary = it.category ? detailSummary(it.fields, it.category, categories) : "";
              return (
                <li key={it.key} className={cn("flex gap-3 px-1 py-3", !canPick && "opacity-75")}>
                  <label className="flex shrink-0 cursor-pointer flex-col items-center gap-2 pt-0.5">
                    <input
                      type="checkbox"
                      checked={it.include && canPick}
                      disabled={!canPick}
                      onChange={(e) => update(it.key, () => ({ include: e.target.checked }))}
                      aria-label={`${isUpdate(it) ? "Update" : "Import"} ${it.title || "this advert"}`}
                      className="size-5 accent-[var(--color-blue)]"
                    />
                    {it.imageUrls[0] ? (
                      // eslint-disable-next-line @next/next/no-img-element -- a preview of the Jiji photo before it is downloaded
                      <img src={it.imageUrls[0]} alt="" referrerPolicy="no-referrer" loading="lazy" className="size-16 rounded-lg border border-hair object-cover" />
                    ) : (
                      <span className="size-16 rounded-lg bg-field" aria-hidden />
                    )}
                  </label>
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className={cn("rounded-md px-2 py-0.5 text-[0.7rem] font-bold", BADGE[s].cls)}>{BADGE[s].label}</span>
                      <a href={it.url} target="_blank" rel="noopener noreferrer" className="text-[0.74rem] font-semibold text-blue hover:underline">
                        Jiji ↗
                      </a>
                    </p>
                    <p className="mt-1 font-heading text-[0.92rem] font-semibold leading-snug text-ink">{it.title || it.url}</p>
                    {summary && <p className="mt-0.5 text-[0.78rem] text-slate">{summary}</p>}
                    {(it.message || it.repeatOf) && <p className="mt-0.5 text-[0.78rem] text-slate">{it.repeatOf ? "Same title as another advert above — only one is imported." : it.message}</p>}
                    {it.duplicateOf && (
                      <Link href={`/admin/products/${it.duplicateOf.slug}`} target="_blank" className="text-[0.76rem] font-semibold text-blue hover:underline">
                        Open “{it.duplicateOf.name}” ↗
                      </Link>
                    )}
                    {it.update && (s === "update" || s === "up-to-date") && (
                      <Link href={`/admin/products/${it.update.slug}`} target="_blank" className="text-[0.76rem] font-semibold text-blue hover:underline">
                        Open “{it.update.name}” ↗{it.update.published ? "" : " (draft)"}
                      </Link>
                    )}
                    {it.status === "possible-duplicate" && it.update && (
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          aria-pressed={Boolean(it.sameProduct)}
                          onClick={() => update(it.key, (x) => ({ sameProduct: !x.sameProduct }))}
                          className={cn("h-8 rounded-full border px-3 text-[0.76rem] font-semibold", it.sameProduct ? "border-blue bg-blue text-white" : "border-hair bg-white text-ink hover:border-blue")}
                        >
                          {it.sameProduct ? "✓ Same product — updating it" : "It’s the same product — update it"}
                        </button>
                      </div>
                    )}
                    {s === "update" && it.update && (
                      <ul className="mt-2 space-y-1.5 rounded-xl bg-field/60 p-2.5 text-[0.8rem] text-ink">
                        {it.update.changes.price && (
                          <ChangeLine checked={it.apply.price} onChange={(v) => update(it.key, (x) => ({ apply: { ...x.apply, price: v } }))}>
                            Price: <s className="text-slate">{formatNaira(it.update.changes.price.from)}</s> → <strong>{formatNaira(it.update.changes.price.to)}</strong>
                          </ChangeLine>
                        )}
                        {it.update.changes.description && (
                          <ChangeLine checked={it.apply.description} onChange={(v) => update(it.key, (x) => ({ apply: { ...x.apply, description: v } }))}>
                            New description from Jiji
                            <details className="mt-0.5">
                              <summary className="cursor-pointer text-[0.74rem] font-semibold text-blue">Show it</summary>
                              <p className="mt-1 whitespace-pre-line text-[0.76rem] text-slate">{it.update.changes.description}</p>
                            </details>
                          </ChangeLine>
                        )}
                        {it.update.changes.brand && (
                          <ChangeLine checked={it.apply.brand} onChange={(v) => update(it.key, (x) => ({ apply: { ...x.apply, brand: v } }))}>
                            Brand: <strong>{it.update.changes.brand}</strong>
                          </ChangeLine>
                        )}
                        {it.update.changes.details && (
                          <ChangeLine checked={it.apply.details} onChange={(v) => update(it.key, (x) => ({ apply: { ...x.apply, details: v } }))}>
                            Add details: {it.update.changes.details.map((d) => `${d.label} ${d.value}`).join(" · ")}
                          </ChangeLine>
                        )}
                      </ul>
                    )}
                    {s !== "update" && s !== "up-to-date" && it.status !== "unreadable" && it.status !== "service" && it.status !== "duplicate" && !it.repeatOf && (
                      <div className="mt-2 grid grid-cols-[minmax(0,1fr)_minmax(0,0.8fr)] gap-2">
                        <label className="block min-w-0">
                          <span className="sr-only">Category</span>
                          <select
                            value={it.category}
                            onChange={(e) => update(it.key, (x) => changeCategory(x, e.target.value))}
                            className={cn(inputClass, "cursor-pointer px-2", !it.category && "border-gold")}
                          >
                            <option value="">Category…</option>
                            {categories.map((c) => (
                              <option key={c.slug} value={c.slug}>
                                {c.parent ? `${categories.find((p) => p.slug === c.parent)?.name ?? c.parent} › ` : ""}
                                {c.name}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="relative block min-w-0">
                          <span className="sr-only">Price in naira</span>
                          <span aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[0.86rem] text-slate">
                            ₦
                          </span>
                          <input
                            inputMode="numeric"
                            value={it.priceText}
                            onChange={(e) => update(it.key, () => ({ priceText: e.target.value }))}
                            placeholder="Price"
                            className={cn(inputClass, "pl-6", s === "needs-price" && "border-gold")}
                          />
                        </label>
                      </div>
                    )}
                    {s !== "update" && s !== "up-to-date" && it.priceText && Number(it.priceText.replace(/[,\s₦]/g, "")) > 0 && it.status !== "duplicate" && (
                      <p className="mt-1 text-[0.74rem] text-slate">
                        {formatNaira(Number(it.priceText.replace(/[,\s₦]/g, "")))} · {it.imageUrls.length} photo{it.imageUrls.length === 1 ? "" : "s"}
                        {it.typeId === null && it.category ? ` · ${PRODUCT_TYPES[typeOfCategory(it.category)]?.label ?? ""}` : ""}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>

          <div className="sticky bottom-0 -mx-3 mt-2 border-t border-hair bg-white/95 px-3 py-3 backdrop-blur sm:-mx-5 sm:px-5">
            {progress ? (
              <div role="status" aria-live="polite">
                <p className="text-[0.86rem] font-semibold text-ink">
                  Saving… {progress.done} of {progress.total}
                </p>
                <div className="mt-2 h-2 overflow-hidden rounded-full bg-field">
                  <div className="h-full rounded-full bg-blue transition-all" style={{ width: `${Math.round((progress.done / progress.total) * 100)}%` }} />
                </div>
                <p className="mt-1 text-[0.74rem] text-slate">Keep this page open — photos are being copied from Jiji.</p>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[0.84rem] text-ink">
                  <strong>{chosen.length}</strong> of {items.length} ticked
                  {toAdd.length > 0 && (publish ? " · new ones go live" : " · new ones saved as drafts")}
                </p>
                <button type="button" disabled={!chosen.length || Boolean(busy)} onClick={run} className={cn(buttonClass, "h-11 w-full sm:w-auto")}>
                  {[toAdd.length ? `Import ${toAdd.length} new` : "", toUpdate.length ? `Update ${toUpdate.length}` : ""].filter(Boolean).join(" · ") || "Import"}
                </button>
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

function ChangeLine({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: React.ReactNode }) {
  return (
    <li>
      <label className="flex cursor-pointer items-start gap-2">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 size-4 shrink-0 accent-[var(--color-blue)]" />
        <span className="min-w-0">{children}</span>
      </label>
    </li>
  );
}
