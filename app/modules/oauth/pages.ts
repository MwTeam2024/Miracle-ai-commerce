import { doc, esc } from "../protocols/link/aipage";
import type { StoreSummary } from "../marketplace/stores.server";
import { PLATFORM_NAMES, SCOPES, type Platform, type Scope } from "./oauth";

// Pages of /oauth/authorize: choose a store (MCP URL for all stores), then agree and log in at that store.
// The buyer always sees which app asks, for which store, and what it may do.

export function oauthHtmlResponse(html: string, status = 200) {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      // No framing (click-jacking of the consent button). form-action is open: "Cancel" goes back to the app,
      // which may be a desktop app on http://localhost or its own scheme.
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https:; base-uri 'none'; frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
    },
  });
}

const hidden = (fields: [string, string][]) => fields.map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("");

const appLabel = (clientName: string, platform: Platform) =>
  platform === "OTHER" || clientName.toLowerCase().includes(PLATFORM_NAMES[platform].toLowerCase())
    ? esc(clientName)
    : `${esc(clientName)} (${PLATFORM_NAMES[platform]})`;

export function storePickerHtml(i: { clientName: string; platform: Platform; stores: StoreSummary[]; query: string | null; fields: [string, string][] }) {
  const list = i.stores.length
    ? i.stores
        .map(
          (s) => `<article><form method="get" action="/oauth/authorize">${hidden(i.fields)}<input type="hidden" name="store" value="${esc(s.slug)}">
<h3>${esc(s.name)}</h3><p class="muted">${esc(s.description ?? s.domain)}</p><button class="btn">Shop at ${esc(s.name)}</button></form></article>`,
        )
        .join("")
    : `<p>No stores found${i.query ? ` for “${esc(i.query)}”` : ""}.</p>`;
  return doc(
    "Choose a store",
    `<h1>Choose a store</h1><p>${appLabel(i.clientName, i.platform)} wants to shop for you. Which store?</p>
<form method="get" action="/oauth/authorize">${hidden(i.fields)}<label>Find a store<input name="q" maxlength="80" value="${esc(i.query ?? "")}"></label><button class="btn">Search</button></form>
${list}`,
  );
}

export function consentHtml(i: { clientName: string; platform: Platform; storeName: string; storeSlug: string; scopes: Scope[]; fields: [string, string][] }) {
  const items = i.scopes.map((s) => `<li>${esc(SCOPES[s])}</li>`).join("");
  return doc(
    `Connect to ${i.storeName}`,
    `<h1>Shop at ${esc(i.storeName)} with ${appLabel(i.clientName, i.platform)}</h1>
<p>${appLabel(i.clientName, i.platform)} will be able to:</p><ul>${items}</ul>
<p class="muted">You log in with your own account at ${esc(i.storeName)}. Payments happen on the store’s checkout or by Cash on Delivery you confirm with a code: the app never sees card details.
You can disconnect any time in the app.</p>
<form method="post" action="/oauth/authorize">${hidden(i.fields)}<input type="hidden" name="store" value="${esc(i.storeSlug)}">
<button class="btn" name="decision" value="allow">Continue to ${esc(i.storeName)} login</button>
<p><button class="linkbtn" name="decision" value="deny">Cancel</button></p></form>`,
  );
}

export function oauthErrorHtml(title: string, message: string) {
  return doc(title, `<h1>${esc(title)}</h1><p>${esc(message)}</p><p class="muted">You can close this window and try again from the app.</p>`);
}
