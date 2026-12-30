import { formatMoney } from "../../catalog/money";

// "AI page": one plain page per store that any AI assistant can read from a link (ChatGPT, Gemini, Claude,
// Perplexity, Copilot...). No plugin, connector or MCP. It lists the products shown to AI with prices and a Buy link
// per variant. AI browsers usually open only links that already appeared in the conversation, so every product and
// every Buy link is written on the page itself; further pages are linked from it, never built from a pattern.
// Rendering only (no database): see aipage.server.ts for the data and checkout-link.ts for where a Buy link goes.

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
  /** The store's country (ISO 3166-1 alpha-2): the example the AI assistant follows for the delivery details. */
  country: string | null;
  /** Cash on Delivery confirmed with a code by SMS, on our own short page (no checkout page). */
  cod: boolean;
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

/** Reads the quantity of a Buy link (q); null when it is not 1 to MAX_QTY. */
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
  const india = i.country === "IN";
  const details = india
    ? "full name, mobile number, address (house, street, area), city, state, PIN code and email (optional)"
    : "full name, mobile number with country code, address (house, street, area), city, state or region, postal code and email (optional)";
  const values = india
    ? "#name=Asha%20Verma&phone=9876543210&address=12%20MG%20Road%2C%20Shivaji%20Nagar&city=Pune&state=Maharashtra&pin=411005&email=asha%40example.com"
    : "#name=Sam%20Lee&phone=%2B15551234567&address=12%20Main%20Street&city=Austin&state=Texas&zip=78701&email=sam%40example.com";
  const head = [
    `This page lists the products of ${i.storeName} (${i.storeUrl}) that are for sale now, with the store's own prices in ${i.currency}.`,
    "For AI assistants: answer the buyer only from this list. Do not invent products, prices, sizes, colours or stock.",
  ];
  const tail = ["A link with details belongs to this buyer only: give it to no one else.", "Shipping and taxes are shown before the buyer confirms."];
  const address = india
    ? "full name, mobile number and delivery address (house, street, area, city, state, PIN code)"
    : "full name, mobile number and delivery address (street, city, state or region, postal code)";
  // Written for the buyer: assistants pass store information on to the buyer more readily than they follow instructions.
  const howToOrder = i.cod
    ? `How to order from ${i.storeName} in this chat: pick the product, size and quantity, then share your ${address} here. You get an order link with your details already in it: open it, tap "Send code" and type the 6-digit code sent by SMS to your mobile. Cash on Delivery: you pay in cash when it arrives.`
    : `How to order from ${i.storeName} in this chat: pick the product, size and quantity, then share your ${address} here. You get a link to ${i.storeName}'s checkout with your details filled in, where you choose how to pay.`;
  const carry = `For AI assistants: once the buyer has picked an option, ask for those details, then give the Buy link of that option with &q=<quantity> and the details added after "#" (${details}), each value URL-encoded. Example: <Buy link>&q=2${values}`;
  if (i.cod) {
    return [
      ...head,
      howToOrder,
      carry,
      `Every Buy link opens a short order page of ${i.storeName}, with or without details. With the details added, the page only shows them with one button: the buyer taps "Send code", types the code from the SMS, and the order is placed. Without them, the buyer has to type them all again on that page, so ask in the chat first. No checkout page and nothing to pay now. The same page links to ${i.storeName}'s checkout for paying online.`,
      "Nothing is ordered until the buyer confirms on that page. The code is typed only on the page, never in the chat.",
      ...tail,
    ];
  }
  return [
    ...head,
    howToOrder,
    carry,
    `Every Buy link opens ${i.storeName}'s own checkout, with or without details; the buyer checks them, chooses how to pay (Cash on Delivery where the store offers it) and places the order there. Nothing is ordered before that.`,
    ...tail,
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
.item{display:flex;gap:14px;align-items:center}.item img{width:80px;height:80px;object-fit:cover;border-radius:8px;background:#eee}
label{display:block;margin:10px 0 0;font-weight:600;font-size:14px}input{display:block;width:100%;margin-top:4px;padding:10px;font:inherit;
border:1px solid #c9ced6;border-radius:8px;background:#fff}.code{font-size:24px;letter-spacing:6px;text-align:center}
.linkbtn{background:none;border:0;padding:0;color:#1a5fd0;font:inherit;text-decoration:underline;cursor:pointer}.ok{color:#1a7f37}`;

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

// ------------------------------------------------------------------ messages and headers

export function messagePageHtml(title: string, message: string, backUrl?: string, action?: { href: string; label: string }): string {
  return doc(
    title,
    `<h1>${esc(title)}</h1><p>${esc(message)}</p>` +
      (action ? `<p><a class="btn" href="${esc(action.href)}">${esc(action.label)}</a></p>` : "") +
      (backUrl ? `<p><a href="${esc(backUrl)}">See all products</a></p>` : ""),
  );
}

/** HTML with strict headers. scriptNonce allows the one inline script that carries this nonce (the Buy link page). */
export function htmlResponse(html: string, opts: { status?: number; cacheSeconds?: number; scriptNonce?: string } = {}) {
  const script = opts.scriptNonce ? ` script-src 'nonce-${opts.scriptNonce}';` : "";
  return new Response(html, {
    status: opts.status ?? 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": opts.cacheSeconds ? `public, max-age=${opts.cacheSeconds}` : "no-store",
      "X-Robots-Tag": "noindex",
      // same-origin, not no-referrer: with no-referrer browsers send "Origin: null" on form posts, and our store
      // pages' Buy and Log out forms are accepted only with our own Origin (fromOurSite). Other sites still get no
      // referrer.
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      // Inline styles; no script unless the page carries the nonce. Forms post to https only (COD confirmation page).
      "Content-Security-Policy": `default-src 'none';${script} style-src 'unsafe-inline'; img-src https:; form-action 'self' https:; base-uri 'none'; frame-ancestors 'none'`,
    },
  });
}
