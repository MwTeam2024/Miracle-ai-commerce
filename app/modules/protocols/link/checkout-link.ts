import { STATE_CODE_BY_KEY } from "../../commerce/india";
import { doc, esc } from "./aipage";

// The Buy link of the AI page ends on the store's own checkout, with the buyer's details from the chat filled in.
//
// The AI assistant adds the details after "#" (name, phone, address...). Browsers never send that part to a server, so
// the details never reach our server or its request log (react-router-serve logs every URL with its query). The page
// below reads them in the buyer's browser and forwards the buyer at once to the store's checkout permalink
// (shopify.dev/docs/agents/carts-and-checkout/permalinks):
//   https://<store>/buy/<variant_id>:<qty>?buyer/email=...&fulfillment/methods/0/destinations/0/street_address=...
// A store that does not list /buy in /.well-known/ucp gets the legacy cart permalink /cart/<variant_id>:<qty>?checkout[...].
// The buyer checks the details, picks how to pay (Cash on Delivery where the store offers it) and places the order.

export type Field =
  | "email"
  | "phone"
  | "firstName"
  | "lastName"
  | "street"
  | "city"
  | "region"
  | "zip"
  | "country";

export type ForwardConfig = {
  /** The store's checkout link for the item, without buyer details. */
  base: string;
  /** Our field -> the query parameter names of the store's link. */
  names: Partial<Record<Field, string[]>>;
  /** Added once when the link carries a name, phone or address. */
  withAddress: Record<string, string>;
  /** The store's country (ISO 3166-1 alpha-2): decides the phone format and the state codes. */
  country: string | null;
  /** The value sent as the address country (a code for /buy, the English name for the legacy link). */
  countryParam: string | null;
  /** India: state code by the state name in lower case letters only ("tamilnadu"). */
  regions: Record<string, string> | null;
};

const DEST = "fulfillment/methods/0/destinations/0/";
export const BUY_NAMES: ForwardConfig["names"] = {
  email: ["buyer/email"],
  phone: ["buyer/phone_number", `${DEST}phone_number`],
  firstName: [`${DEST}first_name`],
  lastName: [`${DEST}last_name`],
  street: [`${DEST}street_address`],
  city: [`${DEST}address_locality`],
  region: [`${DEST}address_region`],
  zip: [`${DEST}postal_code`],
  country: [`${DEST}address_country`],
};

const SHIP = "checkout[shipping_address]";
export const CART_NAMES: ForwardConfig["names"] = {
  email: ["checkout[email]"],
  phone: [`${SHIP}[phone]`],
  firstName: [`${SHIP}[first_name]`],
  lastName: [`${SHIP}[last_name]`],
  street: [`${SHIP}[address1]`],
  city: [`${SHIP}[city]`],
  region: [`${SHIP}[province]`],
  zip: [`${SHIP}[zip]`],
  country: [`${SHIP}[country]`],
};

/** utm_source of the Buy link (ChatGPT adds utm_source=chatgpt.com), for the store's own reports. */
export function sourceOf(raw: string | null | undefined) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  return /^[a-z0-9._-]{1,40}$/.test(s) ? s : "ai_assistant";
}

/** The /buy endpoint from the store's /.well-known/ucp, only when it is plain https on one of the store's domains. */
export function trustedPermalink(
  endpoint: string | null | undefined,
  domains: (string | null | undefined)[],
): string | null {
  if (!endpoint) return null;
  const allowed = domains.filter(Boolean).map((d) => String(d).toLowerCase());
  try {
    const u = new URL(endpoint);
    if (
      u.protocol !== "https:" ||
      u.port ||
      u.username ||
      u.password ||
      u.search ||
      u.hash
    )
      return null;
    if (!allowed.includes(u.hostname.toLowerCase())) return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

function countryName(code: string) {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}

const query = (pairs: ([string, string] | null)[]) =>
  pairs
    .filter((p): p is [string, string] => p !== null)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");

export function checkoutConfig(o: {
  /** https://<store>/buy (already checked with trustedPermalink), or null for the legacy cart link. */
  permalink: string | null;
  ucpVersion: string | null;
  shopDomain: string;
  /** Shopify's numeric variant id. */
  variantId: string;
  qty: number;
  country: string | null;
  source: string;
}): ForwardConfig {
  if (!/^\d{1,20}$/.test(o.variantId))
    throw new Error("variantId must be Shopify's numeric variant id");
  const country = o.country && /^[A-Z]{2}$/.test(o.country) ? o.country : null;
  const regions = country === "IN" ? STATE_CODE_BY_KEY : null;
  const item = `${o.variantId}:${o.qty}`;
  if (o.permalink) {
    const params = query([
      o.ucpVersion && /^\d{4}-\d{2}-\d{2}$/.test(o.ucpVersion)
        ? ["ucp/version", o.ucpVersion]
        : null,
      country ? ["context/address_country", country] : null,
      ["attribution/utm_source", o.source],
      ["attribution/utm_medium", "ai_page"],
    ]);
    return {
      base: `${o.permalink}/${item}?${params}`,
      names: BUY_NAMES,
      withAddress: { "fulfillment/methods/0/type": "shipping" },
      country,
      countryParam: country,
      regions,
    };
  }
  return {
    base: `https://${o.shopDomain}/cart/${item}?${query([["ref", o.source]])}`,
    names: CART_NAMES,
    withAddress: {},
    country,
    countryParam: country ? countryName(country) : null,
    regions,
  };
}

/**
 * Runs in the buyer's browser: the store's checkout link with the details from the part after "#" of our link
 * (name, phone, address, city, state, pin, email). Values that do not look right are left out; the buyer types them
 * at checkout. Plain ES2015 (no build step); the tests run this same text.
 */
export const FORWARD_JS = String.raw`function checkoutTarget(cfg, hash) {
  var d = new URLSearchParams(String(hash || "").replace(/^#/, ""));
  function get(keys, max) {
    for (var i = 0; i < keys.length; i++) {
      var s = (d.get(keys[i]) || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
      if (s) return s.slice(0, max).trim();
    }
    return "";
  }
  var v = {};
  var email = get(["email"], 100);
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) v.email = email;
  var rawPhone = get(["phone", "mobile"], 30), digits = rawPhone.replace(/\D/g, "");
  if (cfg.country === "IN") {
    if (digits.length === 12 && digits.slice(0, 2) === "91") digits = digits.slice(2);
    if (digits.length === 11 && digits.charAt(0) === "0") digits = digits.slice(1);
    if (/^[6-9]\d{9}$/.test(digits)) v.phone = "+91" + digits;
  } else if (rawPhone.charAt(0) === "+" && digits.length >= 8 && digits.length <= 15) {
    v.phone = "+" + digits;
  }
  var name = get(["name"], 60).split(" ");
  if (name.length > 1) { v.firstName = name[0]; v.lastName = name.slice(1).join(" "); }
  else if (name[0]) v.lastName = name[0];
  var street = get(["address", "street"], 120);
  if (street) v.street = street;
  var city = get(["city"], 50);
  if (city) v.city = city;
  var state = get(["state"], 50);
  if (state) v.region = (cfg.regions && cfg.regions[state.toLowerCase().replace(/[^a-z]/g, "")]) || state;
  var zip = get(["pin", "pincode", "zip"], 12).replace(/\s/g, "");
  if (zip) v.zip = zip;
  var parts = [], k, j;
  if (v.phone || v.lastName || v.street || v.city || v.region || v.zip) {
    if (cfg.countryParam) v.country = cfg.countryParam;
    for (k in cfg.withAddress) parts.push(k + "=" + encodeURIComponent(cfg.withAddress[k]));
  }
  for (k in cfg.names) {
    if (!v[k]) continue;
    for (j = 0; j < cfg.names[k].length; j++) parts.push(cfg.names[k][j] + "=" + encodeURIComponent(v[k]));
  }
  return parts.length ? cfg.base + (cfg.base.indexOf("?") < 0 ? "?" : "&") + parts.join("&") : cfg.base;
}`;

/** JSON that is safe inside a <script> element. */
export function scriptJson(value: unknown) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** The page behind a Buy link: forwards the buyer straight to the store's checkout (needs htmlResponse's scriptNonce). */
export function forwardPageHtml(i: {
  storeName: string;
  itemName: string;
  cfg: ForwardConfig;
  nonce: string;
}) {
  return doc(
    `Opening ${i.storeName} checkout`,
    `<h1>Opening ${esc(i.storeName)} checkout…</h1>
<p>${esc(i.itemName)}</p>
<p class="muted">The details you gave in the chat are filled in at checkout. Check them, choose how to pay and place the order there. Nothing is ordered before that.</p>
<p><a class="btn" id="go" href="${esc(i.cfg.base)}" rel="noreferrer">Continue to checkout</a></p>
<script nonce="${esc(i.nonce)}">(function () {
${FORWARD_JS}
var url = checkoutTarget(${scriptJson(i.cfg)}, location.hash);
document.getElementById("go").href = url;
location.replace(url);
})();</script>`,
  );
}
