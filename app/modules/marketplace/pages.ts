import type { ProductCard } from "../catalog/search.server";
import { doc, esc, variantName } from "../protocols/link/aipage";
import type { StoreSummary } from "./stores.server";

// HTML of the marketplace (/stores), a store page (/stores/<slug>, /s/<slug>) and their messages. No script:
// forms post to our own routes. Product text is the merchant's data and is always escaped.

const EXTRA_CSS = `<style>.top{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:12px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px}.card{background:#fff;border:1px solid #e3e6ea;border-radius:12px;padding:12px}
.card img{width:100%;aspect-ratio:1;object-fit:cover;border-radius:8px;background:#eee}.card h3{margin:8px 0 4px}
.row{display:flex;gap:8px;align-items:end}.row select{flex:1}.logo{width:48px;height:48px;object-fit:contain;border-radius:8px;background:#fff}
form.search{display:flex;gap:8px;margin:8px 0 16px}form.search input{margin:0}form.search .btn{margin:0}.btn.small{padding:8px 12px;margin:0}
.note{background:#fff8e6;border:1px solid #f0d98c;border-radius:10px;padding:10px 14px;margin:10px 0}</style>`;

function page(title: string, body: string) {
  return doc(title, body).replace("</head>", `${EXTRA_CSS}</head>`);
}

const pager = (base: string, query: string | null, pageNo: number, hasMore: boolean) => {
  const link = (n: number, label: string) => {
    const u = new URLSearchParams();
    if (query) u.set("q", query);
    if (n > 1) u.set("page", String(n));
    const qs = u.toString();
    return `<a href="${esc(base + (qs ? `?${qs}` : ""))}">${label}</a>`;
  };
  const parts = [pageNo > 1 ? link(pageNo - 1, "← Previous") : "", hasMore ? link(pageNo + 1, "Next →") : ""].filter(Boolean);
  return parts.length ? `<p>${parts.join(" · ")}</p>` : "";
};

export function marketplaceHtml(i: { stores: StoreSummary[]; query: string | null; page: number; hasMore: boolean }) {
  const cards = i.stores.length
    ? `<div class="grid">${i.stores
        .map(
          (s) => `<div class="card">${s.logo_url ? `<img class="logo" src="${esc(s.logo_url)}" alt="">` : ""}
<h3><a href="/stores/${esc(s.slug)}">${esc(s.name)}</a></h3>
<p class="muted">${esc(s.description ?? s.domain)}</p>
<p class="meta">${esc([s.country, s.currency].filter(Boolean).join(" · "))}${s.cash_on_delivery ? " · Cash on Delivery" : ""}</p></div>`,
        )
        .join("")}</div>`
    : `<p>No stores found${i.query ? ` for “${esc(i.query)}”` : ""}.</p>`;
  return page(
    "Stores · Miracle AI Commerce",
    `<h1>Shop with AI: stores</h1>
<form class="search" method="get" action="/stores"><input name="q" maxlength="80" placeholder="Find a store" value="${esc(i.query ?? "")}"><button class="btn small">Search</button></form>
${cards}${pager("/stores", i.query, i.page, i.hasMore)}`,
  );
}

export type StorePageInput = {
  store: StoreSummary;
  basePath: string; // /stores/<slug> or /s/<slug>
  products: ProductCard[];
  query: string | null;
  page: number;
  hasMore: boolean;
  buyer: { name: string | null; email: string | null } | null;
  message?: { text: string; error?: boolean } | null;
  dedicated: boolean; // the merchant's own link: no marketplace navigation
};

function productCard(p: ProductCard, i: StorePageInput) {
  const variants = p.variants.filter((v) => v.available);
  const options = variants
    .map((v) => `<option value="${esc(v.variant_id)}">${esc([variantName(v), v.price_text].filter(Boolean).join(" · "))}</option>`)
    .join("");
  const qty = [1, 2, 3, 4, 5].map((n) => `<option value="${n}">${n}</option>`).join("");
  const action = !variants.length
    ? `<p class="muted">Out of stock</p>`
    : `<form method="post" action="/stores/${esc(i.store.slug)}/buy">
<label>Option<select name="variant">${options}</select></label>
<div class="row"><label>Qty<select name="qty">${qty}</select></label><button class="btn small">Buy</button></div>
<input type="hidden" name="return" value="${esc(i.basePath)}"></form>`;
  return `<div class="card">${p.image ? `<img src="${esc(p.image)}" alt="">` : ""}
<h3>${esc(p.title)}</h3><p class="meta">${esc(p.price_text)}${p.vendor ? ` · ${esc(p.vendor)}` : ""}</p>${action}</div>`;
}

export function storePageHtml(i: StorePageInput) {
  const s = i.store;
  const account = i.buyer
    ? `<form method="post" action="/stores/${esc(s.slug)}/logout"><span class="muted">Logged in${i.buyer.name ? ` as ${esc(i.buyer.name)}` : ""}</span>
<input type="hidden" name="return" value="${esc(i.basePath)}"> <button class="linkbtn">Log out</button></form>`
    : `<a href="/stores/${esc(s.slug)}/login?return=${encodeURIComponent(i.basePath)}">Log in with your ${esc(s.name)} account</a>`;
  const message = i.message ? `<p class="${i.message.error ? "error" : "ok"}">${esc(i.message.text)}</p>` : "";
  const loginNote = !i.buyer
    ? `<p class="note">You pay on ${esc(s.name)}’s own checkout. Logging in with your ${esc(s.name)} account is optional: it fills in your details.</p>`
    : "";
  const grid = i.products.length
    ? `<div class="grid">${i.products.map((p) => productCard(p, i)).join("")}</div>`
    : `<p>No products found${i.query ? ` for “${esc(i.query)}”` : ""}.</p>`;
  return page(
    `${s.name} · Miracle AI Commerce`,
    `${i.dedicated ? "" : `<p><a href="/stores">← All stores</a></p>`}
<div class="top"><h1>${s.logo_url ? `<img class="logo" src="${esc(s.logo_url)}" alt=""> ` : ""}${esc(s.name)}</h1>${account}</div>
${s.description ? `<p class="muted">${esc(s.description)}</p>` : ""}${message}${loginNote}
<form class="search" method="get" action="${esc(i.basePath)}"><input name="q" maxlength="200" placeholder="Search ${esc(s.name)}" value="${esc(i.query ?? "")}"><button class="btn small">Search</button></form>
${grid}${pager(i.basePath, i.query, i.page, i.hasMore)}
<p class="muted">Shop at ${esc(s.name)} from ChatGPT, Claude or any AI app: add <code>${esc(s.mcp_url)}</code> as a connector.</p>`,
  );
}

export { messagePageHtml, htmlResponse } from "../protocols/link/aipage";
