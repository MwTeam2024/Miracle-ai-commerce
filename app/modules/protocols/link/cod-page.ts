import { formatMoney } from "../../catalog/money";
import { doc, esc, MAX_QTY } from "./aipage";

// Cash on Delivery from an AI chat, without a checkout page: what a Buy link opens when the store offers Cash on
// Delivery (with a link to the store's checkout for paying online). Three small pages:
//   1. details: the item and the delivery details the buyer gave in the chat (read from the part after "#" in the
//      browser, so they never reach our server's request log), shown as a short summary when the chat gave them all,
//      editable; "Send code" (POST).
//   2. code: the 6-digit code sent by SMS to the buyer's mobile; "Place order" (POST).
//   3. done: the order number.
// The order goes through the same tools as our MCP server (create_cart, create_checkout cod, confirm_checkout).
// Rendering only: see cod-link.server.ts for the steps.

export type CodFields = {
  name: string;
  phone: string;
  address: string;
  city: string;
  state: string;
  pin: string;
  email: string;
};

type FieldSpec = {
  key: keyof CodFields;
  label: string;
  type: string;
  autocomplete: string;
  max: number;
  required: boolean;
  inputmode?: string;
};

export const COD_FIELDS: FieldSpec[] = [
  {
    key: "name",
    label: "Full name",
    type: "text",
    autocomplete: "name",
    max: 60,
    required: true,
  },
  {
    key: "phone",
    label: "Mobile number",
    type: "tel",
    autocomplete: "tel-national",
    max: 20,
    required: true,
    inputmode: "tel",
  },
  {
    key: "address",
    label: "Address (house, street, area)",
    type: "text",
    autocomplete: "street-address",
    max: 120,
    required: true,
  },
  {
    key: "city",
    label: "City",
    type: "text",
    autocomplete: "address-level2",
    max: 50,
    required: true,
  },
  {
    key: "state",
    label: "State",
    type: "text",
    autocomplete: "address-level1",
    max: 50,
    required: true,
  },
  {
    key: "pin",
    label: "PIN code",
    type: "text",
    autocomplete: "postal-code",
    max: 10,
    required: true,
    inputmode: "numeric",
  },
  {
    key: "email",
    label: "Email (optional)",
    type: "email",
    autocomplete: "email",
    max: 120,
    required: false,
  },
];

export const EMPTY_FIELDS: CodFields = {
  name: "",
  phone: "",
  address: "",
  city: "",
  state: "",
  pin: "",
  email: "",
};

/** The details form as posted; every value trimmed and cut to its field's length. */
export function readCodFields(form: FormData): CodFields {
  const out = { ...EMPTY_FIELDS };
  for (const f of COD_FIELDS) {
    const v = form.get(f.key);
    out[f.key] =
      typeof v === "string"
        ? v.replace(/\s+/g, " ").trim().slice(0, f.max)
        : "";
  }
  return out;
}

/**
 * Runs in the browser: fills empty fields from the part after "#", then removes it from the address bar. When the
 * chat gave every delivery detail, the fields fold into a short "Deliver to" summary (with "Change details"), so the
 * buyer only taps "Send code". Without script the full form shows.
 */
export const FILL_JS = String.raw`(function () {
  // Some assistants add "?utm_source=..." to the very end of a link, after the details.
  var d = new URLSearchParams(String(location.hash || "").replace(/^#/, "").replace(/\?utm_[a-z]+=.*$/i, ""));
  var keys = { name: ["name"], phone: ["phone", "mobile"], address: ["address", "street"], city: ["city"], state: ["state"], pin: ["pin", "pincode", "zip"], email: ["email"] };
  var get = function (id) { return document.getElementById(id); };
  for (var k in keys) {
    var el = get("f-" + k);
    if (!el || el.value) continue;
    for (var i = 0; i < keys[k].length; i++) {
      var v = (d.get(keys[k][i]) || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
      if (v) { el.value = v.slice(0, el.maxLength > 0 ? el.maxLength : 200); break; }
    }
  }
  var box = get("from-chat"), fields = get("fields");
  if (box && fields && location.hash) {
    var complete = true;
    for (k in keys) {
      var f = get("f-" + k);
      if (!f || (k !== "email" && !f.value) || (f.checkValidity && !f.checkValidity())) complete = false;
    }
    if (complete) {
      var val = function (key) { return get("f-" + key).value; };
      get("s-name").textContent = val("name");
      get("s-phone").textContent = val("phone");
      get("s-address").textContent = val("address") + ", " + val("city") + ", " + val("state") + " " + val("pin");
      get("s-email").textContent = val("email");
      get("s-email").hidden = !val("email");
      fields.hidden = true;
      box.hidden = false;
      get("edit").onclick = function () { box.hidden = true; fields.hidden = false; get("f-name").focus(); };
    }
  }
  var online = get("pay-online");
  if (online && location.hash) online.href = online.href.split("#")[0] + location.hash;
  if (location.hash && history.replaceState) history.replaceState(null, "", location.pathname + location.search);
})();`;

const errorLine = (e?: string) =>
  e ? `<p class="error" role="alert">${esc(e)}</p>` : "";

function itemBox(i: {
  itemName: string;
  imageUrl?: string | null;
  lines: string[];
}) {
  return `<div class="guide item">${i.imageUrl ? `<img src="${esc(i.imageUrl)}" alt="">` : ""}<div><h3>${esc(i.itemName)}</h3>${i.lines
    .map((l) => `<p>${esc(l)}</p>`)
    .join("")}</div></div>`;
}

export function codFormHtml(i: {
  storeName: string;
  storeUrl: string;
  itemName: string;
  imageUrl: string | null;
  price: string;
  currency: string;
  qty: number;
  values: CodFields;
  actionUrl: string;
  /** The store's checkout for paying online (the same Buy link with pay=online), or null when not offered. */
  onlineUrl: string | null;
  nonce: string;
  error?: string;
}) {
  const qtyOptions = Array.from({ length: MAX_QTY }, (_, k) => k + 1)
    .map(
      (n) =>
        `<option value="${n}"${n === i.qty ? " selected" : ""}>${n}</option>`,
    )
    .join("");
  const inputs = COD_FIELDS.map(
    (f) =>
      `<label for="f-${f.key}">${esc(f.label)}</label><input id="f-${f.key}" name="${f.key}" type="${f.type}" autocomplete="${f.autocomplete}" maxlength="${f.max}"` +
      `${f.inputmode ? ` inputmode="${f.inputmode}"` : ""}${f.required ? " required" : ""} value="${esc(i.values[f.key])}">`,
  ).join("\n");
  return doc(
    `Cash on Delivery: ${i.storeName}`,
    `<h1>Cash on Delivery order</h1>
${itemBox({ itemName: i.itemName, imageUrl: i.imageUrl, lines: [`${formatMoney(i.price, i.currency)} each`, `Sold by ${i.storeName}. The total with delivery is shown before you confirm.`] })}
${errorLine(i.error)}
<form method="post" action="${esc(i.actionUrl)}" class="guide" style="margin-top:12px">
<input type="hidden" name="step" value="send">
<label for="f-qty">Quantity</label> <select id="f-qty" name="qty">${qtyOptions}</select>
<div id="from-chat" hidden><h3>Deliver to</h3><p id="s-name"></p><p id="s-phone"></p><p id="s-address"></p><p id="s-email"></p>
<p class="muted">Details from your chat. <button class="linkbtn" type="button" id="edit">Change details</button></p></div>
<div id="fields">
${inputs}
</div>
<p class="muted">We send a 6-digit code to this mobile number. The order is placed only after you enter it. You pay in cash when it is delivered.</p>
<button class="btn" type="submit">Send code</button>
</form>
${i.onlineUrl ? `<p class="muted">Prefer to pay online? <a id="pay-online" href="${esc(i.onlineUrl)}">Continue to ${esc(i.storeName)}'s checkout</a></p>` : ""}
<p class="muted">Sold and delivered by <a href="${esc(i.storeUrl)}">${esc(i.storeName)}</a>.</p>
<script nonce="${esc(i.nonce)}">${FILL_JS}</script>`,
  );
}

export function codCodeHtml(i: {
  storeName: string;
  itemName: string;
  qty: number;
  totalText: string;
  breakdown?: {
    subtotal_text: string;
    shipping_text: string;
    tax_text: string | null;
  } | null;
  sentTo: string | null;
  testMode: boolean;
  checkoutId: string;
  actionUrl: string;
  error?: string;
  notice?: string;
}) {
  const lines = [
    `Total ${i.totalText}, to pay in cash on delivery`,
    ...(i.breakdown
      ? [
          `Items ${i.breakdown.subtotal_text} · Delivery ${i.breakdown.shipping_text}${i.breakdown.tax_text ? ` · Tax ${i.breakdown.tax_text}` : ""}`,
        ]
      : []),
  ];
  const hidden = `<input type="hidden" name="checkout" value="${esc(i.checkoutId)}">`;
  const where = i.sentTo
    ? `the code sent to ${i.sentTo}`
    : "the code sent to your mobile";
  return doc(
    `Enter your code: ${i.storeName}`,
    `<h1>Enter the code</h1>
${itemBox({ itemName: i.qty > 1 ? `${i.itemName} × ${i.qty}` : i.itemName, lines })}
${i.notice ? `<p class="ok" role="status">${esc(i.notice)}</p>` : ""}${errorLine(i.error)}
<form method="post" action="${esc(i.actionUrl)}" class="guide" style="margin-top:12px">
<input type="hidden" name="step" value="confirm">${hidden}
<label for="code">Type ${esc(where)}</label>
<input id="code" name="code" class="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required autofocus>
<button class="btn" type="submit">Place order</button>
</form>
<form method="post" action="${esc(i.actionUrl)}"><input type="hidden" name="step" value="resend">${hidden}
<p class="muted">No code? <button class="linkbtn" type="submit">Send a new code</button>. The code expires in 10 minutes.</p></form>
${
  i.testMode
    ? `<p class="muted">Test store: no SMS is sent. The store owner sees the code in the Miracle AI Commerce app in Shopify admin (Carts and orders → Test confirmation codes).</p>`
    : ""
}`,
  );
}

export function codDoneHtml(i: {
  storeName: string;
  storeUrl: string;
  orderName: string;
  totalText: string;
}) {
  return doc(
    `Order placed: ${i.storeName}`,
    `<h1 class="ok">Order placed</h1>
<div class="guide"><h3>Order ${esc(i.orderName)}</h3>
<p>Pay ${esc(i.totalText)} in cash when it is delivered.</p>
<p class="muted">${esc(i.storeName)} will contact you on your mobile number about the delivery. You can close this page and go back to the chat.</p></div>
<p><a href="${esc(i.storeUrl)}">${esc(i.storeName)}</a></p>`,
  );
}
