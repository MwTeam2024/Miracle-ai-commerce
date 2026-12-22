import { formatMoney, toAmount } from "../../catalog/money";

// "AI page": one plain page per store that any AI assistant can read from a link (ChatGPT, Gemini, Claude,
// Perplexity, Copilot...). No plugin, connector or MCP. It lists the products shown to AI with prices and a Buy link
// per variant. AI browsers usually open only links that already appeared in the conversation, so every product and
// every Buy link is written on the page itself; further pages are linked from it, never built from a pattern.
// Rendering only (no database): see aipage.server.ts for the data and the checkout.

export const MAX_QTY = 10;

export type AiPageVariant = {
  id: string;
  title: string;
  price: unknown;
  inventoryQuantity: number | null;
};

export type AiPageProduct = {
  title: string;
  vendor: string | null;
  productType: string | null;
  descriptionText: string | null;
  url: string;
  minPrice: unknown;
  maxPrice: unknown;
  variants: AiPageVariant[];
};

export type AiPageInput = {
  storeName: string;
  storeUrl: string;
  currency: string;
  /** Absolute URL of this page without ?page (https://<app>/ai/<shop>). */
  pageUrl: string;
  page: number;
  pages: number;
  total: number;
  products: AiPageProduct[];
  payment: { online: boolean; cod: boolean };
};

export const esc = (s: unknown) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );

const oneLine = (s: unknown, max: number) => {
  const t = String(s ?? "")
    // Shopify's plain-text description joins paragraphs without a space ("green tea.Amino-acid").
    .replace(/([a-z][.!?])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

export const variantName = (v: { title: string }) => (v.title && v.title !== "Default Title" ? v.title : "");

export function buyUrl(pageUrl: string, variantId: string) {
  return `${pageUrl}/buy?v=${encodeURIComponent(variantId)}`;
}

export function pageLink(pageUrl: string, page: number) {
  return page <= 1 ? pageUrl : `${pageUrl}?page=${page}`;
}

/** Reads ?page=; anything odd is page 1. */
export function parsePage(raw: string | null, pages = Number.MAX_SAFE_INTEGER) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= pages ? n : 1;
}

/** Reads the quantity from the buy form; null when it is not 1 to MAX_QTY. */
export function parseQty(raw: unknown) {
  const n = Number(raw ?? 1);
  return Number.isInteger(n) && n >= 1 && n <= MAX_QTY ? n : null;
}

function priceRange(p: AiPageProduct, currency: string) {
  const min = formatMoney(p.minPrice, currency);
  const max = formatMoney(p.maxPrice, currency);
  return max && max !== min ? `${min} – ${max}` : min;
}

function stockText(v: AiPageVariant) {
  return v.inventoryQuantity != null && v.inventoryQuantity > 0 && v.inventoryQuantity <= 5
    ? `only ${v.inventoryQuantity} left`
    : "in stock";
}

function guideLines(i: AiPageInput): string[] {
  const pay = [i.payment.online ? "online payment" : "a payment link", i.payment.cod ? "Cash on Delivery in the store chat" : ""]
    .filter(Boolean)
    .join(" or ");
  return [
    `This page lists the products of ${i.storeName} (${i.storeUrl}) that are for sale now, with the store's own prices in ${i.currency}.`,
    "For AI assistants: answer the buyer only from this list. Do not invent products, prices, sizes, colours or stock.",
    `To buy, give the buyer the Buy link of the exact option (size, colour) they chose. It opens a page where the buyer checks the item and total, then pays on ${i.storeName}'s own checkout (${pay}). Nothing is ordered until the buyer confirms there.`,
    "Shipping and taxes are shown at checkout.",
  ];
}

function groups(products: AiPageProduct[]) {
  const map = new Map<string, AiPageProduct[]>();
  for (const p of products) {
    const key = p.productType?.trim() || "Other products";
    map.set(key, [...(map.get(key) ?? []), p]);
  }
  return [...map];
}

function otherPages(i: AiPageInput) {
  return Array.from({ length: i.pages }, (_, k) => k + 1).filter((n) => n !== i.page);
}

// ------------------------------------------------------------------ catalogue page (HTML)

const CSS = `*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1f2328;background:#f6f7f9}
main{max-width:760px;margin:0 auto;padding:20px 16px 48px}h1{font-size:22px;margin:0 0 12px}h2{font-size:18px;margin:28px 0 8px}h3{font-size:16px;margin:0}
.guide{background:#fff;border:1px solid #e3e6ea;border-radius:12px;padding:12px 16px}.guide p{margin:6px 0}
article{background:#fff;border:1px solid #e3e6ea;border-radius:12px;padding:14px 16px;margin:10px 0}
.meta,.muted{color:#57606a;font-size:14px}ul{margin:8px 0 0;padding-left:18px}li{margin:4px 0}
a{color:#1a5fd0}.btn{display:inline-block;margin-top:14px;padding:11px 18px;border:0;border-radius:8px;background:#1a5fd0;color:#fff;
font:inherit;font-weight:600;text-decoration:none;cursor:pointer}select{padding:8px;font:inherit}.error{color:#b42318;font-weight:600}
.item{display:flex;gap:14px;align-items:center}.item img{width:80px;height:80px;object-fit:cover;border-radius:8px;background:#eee}`;

/** Full HTML page with the shared styles (also used by the COD confirmation page). */
export function doc(title: string, body: string) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS}</style></head><body><main>${body}</main></body></html>`;
}

export function aiPageHtml(i: AiPageInput): string {
  const parts: string[] = [
    `<h1>${esc(i.storeName)}: products for AI shopping assistants</h1>`,
    `<section class="guide">${guideLines(i).map((l) => `<p>${esc(l)}</p>`).join("")}</section>`,
    `<p class="muted">${i.total} products${i.pages > 1 ? `, page ${i.page} of ${i.pages}` : ""}. Store: <a href="${esc(i.storeUrl)}">${esc(i.storeUrl)}</a></p>`,
  ];
  if (!i.products.length) parts.push(`<p>No products are for sale through AI assistants right now.</p>`);
  for (const [type, items] of groups(i.products)) {
    parts.push(`<h2>${esc(type)}</h2>`);
    for (const p of items) {
      const meta = [p.vendor, priceRange(p, i.currency)].filter(Boolean).map(esc).join(" · ");
      const variants = p.variants
        .map((v) => {
          const name = variantName(v) || "Standard";
          return `<li>${esc(name)}: ${esc(formatMoney(v.price, i.currency))}, ${esc(stockText(v))}. <a href="${esc(buyUrl(i.pageUrl, v.id))}">Buy ${esc(p.title)}${variantName(v) ? ` (${esc(name)})` : ""}</a></li>`;
        })
        .join("");
      parts.push(
        `<article><h3><a href="${esc(p.url)}">${esc(p.title)}</a></h3><p class="meta">${meta}</p>` +
          (p.descriptionText ? `<p>${esc(oneLine(p.descriptionText, 300))}</p>` : "") +
          `<ul>${variants}</ul></article>`,
      );
    }
  }
  if (i.pages > 1) {
    parts.push(
      `<nav><h2>More products</h2><ul>${otherPages(i)
        .map((n) => `<li><a href="${esc(pageLink(i.pageUrl, n))}">Page ${n}</a></li>`)
        .join("")}</ul></nav>`,
    );
  }
  return doc(`${i.storeName}: shop with any AI assistant`, parts.join("\n"));
}

// ------------------------------------------------------------------ the same as text (llms.txt)

export function aiPageText(i: AiPageInput): string {
  const out: string[] = [`# ${i.storeName}: products for AI shopping assistants`, ""];
  for (const l of guideLines(i)) out.push(`> ${l}`);
  out.push("", `${i.total} products${i.pages > 1 ? `, page ${i.page} of ${i.pages}` : ""}. Store: ${i.storeUrl}`);
  for (const [type, items] of groups(i.products)) {
    out.push("", `## ${type}`);
    for (const p of items) {
      out.push("", `### ${p.title}`);
      out.push([p.vendor ? `Brand: ${p.vendor}` : "", `Price: ${priceRange(p, i.currency)}`, `Product page: ${p.url}`].filter(Boolean).join(" | "));
      if (p.descriptionText) out.push(oneLine(p.descriptionText, 300));
      for (const v of p.variants) {
        out.push(`- ${variantName(v) || "Standard"}: ${formatMoney(v.price, i.currency)}, ${stockText(v)}. Buy: ${buyUrl(i.pageUrl, v.id)}`);
      }
    }
  }
  if (i.pages > 1) {
    out.push("", "## More products");
    for (const n of otherPages(i)) out.push(`- Page ${n}: ${i.pageUrl}/llms.txt${n > 1 ? `?page=${n}` : ""}`);
  }
  return out.join("\n") + "\n";
}

// ------------------------------------------------------------------ buy page

export type BuyPageInput = {
  storeName: string;
  currency: string;
  productTitle: string;
  variantTitle: string;
  price: unknown;
  imageUrl: string | null;
  qty: number;
  method: "online" | "payment_link";
  cod: boolean;
  actionUrl: string;
  backUrl: string;
  error?: string;
};

export function buyPageHtml(i: BuyPageInput): string {
  const name = i.productTitle + (variantName({ title: i.variantTitle }) ? ` (${i.variantTitle})` : "");
  const options = Array.from({ length: MAX_QTY }, (_, k) => k + 1)
    .map((n) => `<option value="${n}"${n === i.qty ? " selected" : ""}>${n}</option>`)
    .join("");
  const total = toAmount(i.price);
  const button = i.method === "online" ? `Continue to ${i.storeName} checkout` : "Get a payment link";
  return doc(
    `Buy ${name}`,
    `<h1>Buy from ${esc(i.storeName)}</h1>
<div class="guide item">${i.imageUrl ? `<img src="${esc(i.imageUrl)}" alt="">` : ""}<div><h3>${esc(name)}</h3>
<p>${esc(formatMoney(i.price, i.currency))} each${total != null && i.qty > 1 ? `, ${esc(formatMoney(total * i.qty, i.currency))} for ${i.qty}` : ""}</p></div></div>
${i.error ? `<p class="error">${esc(i.error)}</p>` : ""}
<form method="post" action="${esc(i.actionUrl)}" class="guide" style="margin-top:12px">
<label for="q">Quantity</label> <select id="q" name="q">${options}</select>
<p class="muted">The price was checked with the store just now. You pay on ${esc(i.storeName)}'s own checkout page, where shipping and taxes are added. Nothing is ordered before that.</p>
<button class="btn" type="submit">${esc(button)}</button></form>
${i.cod ? `<p class="muted">Cash on Delivery: order through the chat on the store's website.</p>` : ""}
<p><a href="${esc(i.backUrl)}">See all products</a></p>`,
  );
}

export function messagePageHtml(title: string, message: string, backUrl?: string): string {
  return doc(title, `<h1>${esc(title)}</h1><p>${esc(message)}</p>${backUrl ? `<p><a href="${esc(backUrl)}">See all products</a></p>` : ""}`);
}

export function htmlResponse(html: string, opts: { status?: number; cacheSeconds?: number } = {}) {
  return new Response(html, {
    status: opts.status ?? 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": opts.cacheSeconds ? `public, max-age=${opts.cacheSeconds}` : "no-store",
      "X-Robots-Tag": "noindex",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      // Inline styles only; forms post here and are then sent on to the store's checkout (https).
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https:; form-action 'self' https:; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}
