import { appUrl } from "../../../env.server";
import { TAP_META } from "../../commerce/cod-confirm";

// The cards an MCP Apps host (ChatGPT plugins, Claude and others) shows inside the chat: products, options, cart,
// the Cash on Delivery confirmation link and the placed order. One HTML page serves every tool; it picks a view from the
// tool's structuredContent and builds it with textContent only (product text is store data, never markup).
// Buttons send the buyer's choice back as a chat message, so the model still makes every write call
// (create_cart, create_checkout, confirm_checkout) and the buyer sees each step in the conversation.

/** Change the name (v2, v3...) when the page changes in a way old chats must not reuse: hosts cache by URI. */
export const WIDGET_URI = "ui://miracle-commerce/shop-v4.html";
export const WIDGET_MIME = "text/html;profile=mcp-app";

/** Product images of Shopify stores. Other image hosts are not allowed by the card's CSP (the image is hidden). */
const IMAGE_DOMAINS = ["https://cdn.shopify.com"];

// Tools whose result is shown as a card, with the short status lines the host shows while and after they run.
const UI_TOOLS: Record<string, [invoking: string, invoked: string]> = {
  search_products: ["Searching the store…", "Products found"],
  recommend_products: ["Finding suggestions…", "Suggestions ready"],
  get_product_details: ["Opening the product…", "Product opened"],
  get_product_variants: ["Checking options…", "Options ready"],
  create_cart: ["Adding to cart…", "Cart ready"],
  update_cart: ["Updating the cart…", "Cart updated"],
  get_cart: ["Opening the cart…", "Cart opened"],
  apply_discount: ["Checking the code…", "Code checked"],
  create_checkout: ["Starting checkout…", "Checkout started"],
  confirm_checkout: ["Checking the order…", "Order checked"],
};

/** _meta for tools/list: links the tool to the card (MCP Apps key plus ChatGPT's older alias). */
export function toolUiMeta(name: string): Record<string, unknown> | undefined {
  // Called by the card after the buyer's tap; hidden from the model.
  if (name === "place_cod_order") return { ui: { visibility: ["app"] }, "openai/visibility": "private", "openai/widgetAccessible": true };
  const status = UI_TOOLS[name];
  if (!status) return undefined;
  return {
    ui: { resourceUri: WIDGET_URI },
    "openai/outputTemplate": WIDGET_URI,
    "openai/toolInvocation/invoking": status[0],
    "openai/toolInvocation/invoked": status[1],
  };
}

function origin(url: string): string | null {
  try {
    return url ? new URL(url).origin : null;
  } catch {
    return null;
  }
}

/** _meta of the card resource: border, the app's own domain, and what the sandboxed page may load. */
export function widgetResourceMeta(): Record<string, unknown> {
  const domain = origin(appUrl());
  return {
    ui: {
      prefersBorder: true,
      csp: { connectDomains: [], resourceDomains: IMAGE_DOMAINS },
      ...(domain ? { domain } : {}),
    },
    // ChatGPT's older names for the same settings (some hosts still read only these).
    "openai/widgetPrefersBorder": true,
    "openai/widgetCSP": { connect_domains: [], resource_domains: IMAGE_DOMAINS },
    "openai/widgetDescription": "Shows the products, cart and order from the store. The buyer's taps come back as chat messages.",
    ...(domain ? { "openai/widgetDomain": domain } : {}),
  };
}

export function widgetResource() {
  return { uri: WIDGET_URI, name: "shop-cards", title: "Store cards", mimeType: WIDGET_MIME, _meta: widgetResourceMeta() };
}

export function readWidget() {
  return { contents: [{ uri: WIDGET_URI, mimeType: WIDGET_MIME, text: WIDGET_HTML, _meta: widgetResourceMeta() }] };
}

// String.raw: the script's regular expressions keep their backslashes. The page has no `${` and no backtick.
export const WIDGET_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Miracle AI Commerce</title>
<style>
:root{--fg:#1a1a1a;--muted:#6b6b6b;--line:#e3e3e3;--card:#f7f7f7;--bg:#fff;--accent:#0b6b3a;--accent-fg:#fff;--warn:#b42318}
[data-theme=dark]{--fg:#f2f2f2;--muted:#a3a3a3;--line:#3a3a3a;--card:#262626;--bg:#1b1b1b;--accent:#41b57c;--accent-fg:#0d0d0d;--warn:#ff8a73}
*{box-sizing:border-box}
html,body{margin:0;background:transparent;color:var(--fg);font:14px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
#app{padding:12px}
#app:empty{padding:0}
.store{color:var(--muted);font-size:12px;margin:0 0 8px}
.row{display:flex;gap:10px;overflow-x:auto;padding-bottom:4px;scroll-snap-type:x mandatory}
.card{flex:0 0 164px;scroll-snap-align:start;background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden;display:flex;flex-direction:column}
.pic{width:100%;aspect-ratio:1/1;object-fit:cover;background:var(--line);display:block}
.body{padding:8px 10px 10px;display:flex;flex-direction:column;gap:4px;flex:1}
.title{font-weight:600;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.price{font-weight:600;white-space:nowrap}
.muted{color:var(--muted);font-size:12px}
.err{color:var(--warn)}
.ok{color:var(--accent);font-weight:700;font-size:16px;margin-bottom:4px}
button{font:inherit;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--fg);padding:7px 10px;cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-fg);font-weight:600}
button:disabled{opacity:.5;cursor:default}
.card button{margin-top:auto}
.panel{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px}
.panel+.panel{margin-top:10px}
.detail{display:flex;gap:12px;align-items:flex-start}
.thumb{width:88px;height:88px;flex:0 0 88px;object-fit:cover;border-radius:8px;background:var(--line)}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.line{display:flex;justify-content:space-between;gap:10px;padding:7px 0;border-bottom:1px solid var(--line)}
.sum{display:flex;justify-content:space-between;gap:10px;padding-top:6px}
.total{font-weight:700;font-size:15px}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
p{margin:8px 0 0}
</style>
</head>
<body>
<div id="app"></div>
<script>
(function () {
  "use strict";
  var app = document.getElementById("app");
  var hasHost = window.parent && window.parent !== window;
  var nextId = 1, pending = {}, lastKey = "", tap = null, ready = false, lastSize = "";

  // ---------------------------------------------------------------- small DOM helpers (text only, never HTML)
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function add(parent) {
    for (var i = 1; i < arguments.length; i++) if (arguments[i]) parent.appendChild(arguments[i]);
    return parent;
  }
  function str(v) { return typeof v === "string" ? v : v === undefined || v === null ? "" : String(v); }
  // Store text goes into the buyer's chat message: one short line, no quotes or brackets.
  function clean(v) { return str(v).replace(/[\r\n"<>\u201c\u201d]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60); }
  function https(u) { return typeof u === "string" && /^https:\/\//i.test(u) ? u : null; }
  function picture(src, alt, cls) {
    var u = https(src);
    var i = el("img", cls);
    if (!u) { i.style.visibility = "hidden"; return i; }
    i.src = u; i.alt = str(alt); i.loading = "lazy";
    i.onerror = function () { i.style.visibility = "hidden"; };
    return i;
  }
  function button(label, primary, onClick, keepEnabled) {
    var b = el("button", primary ? "primary" : "", label);
    b.type = "button";
    b.onclick = function () { if (!keepEnabled) b.disabled = true; onClick(); };
    return b;
  }
  function sum(label, value, cls) {
    if (!value) return null;
    return add(el("div", "sum" + (cls ? " " + cls : "")), el("span", "", label), el("span", "", value));
  }

  // ---------------------------------------------------------------- host bridge
  // MCP Apps messages over postMessage; ChatGPT's window.openai is used first where it exists.
  function post(msg) { if (hasHost) window.parent.postMessage(msg, "*"); }
  function request(method, params) {
    return new Promise(function (resolve, reject) {
      if (!hasHost) { reject({ code: "NO_HOST" }); return; }
      var id = "w" + nextId++;
      pending[id] = { resolve: resolve, reject: reject };
      post({ jsonrpc: "2.0", id: id, method: method, params: params || {} });
      setTimeout(function () { if (pending[id]) { delete pending[id]; reject({ code: "TIMEOUT" }); } }, 20000);
    });
  }
  window.addEventListener("message", function (e) {
    if (e.source !== window.parent) return;
    var m = e.data;
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0") return;
    if (m.id !== undefined && m.id !== null && !m.method) {
      var p = pending[m.id];
      if (p) { delete pending[m.id]; if (m.error) p.reject(m.error); else p.resolve(m.result); }
      return;
    }
    if (m.method === "ui/notifications/tool-result") { keepTap(m.params); show(m.params && m.params.structuredContent); }
    else if (m.method === "ui/notifications/host-context-changed") theme(m.params && m.params.theme);
    // Requests from the host (for example ui/resource-teardown) only need an empty answer.
    if (m.method && m.id !== undefined && m.id !== null) post({ jsonrpc: "2.0", id: m.id, result: {} });
  });

  function theme(t) { if (t === "dark" || t === "light") document.documentElement.setAttribute("data-theme", t); }

  function hint(text) { add(app, el("p", "muted", text)); resized(); }

  /** The buyer's choice, sent as their next chat message. */
  function say(text) {
    var o = window.openai;
    if (o && typeof o.sendFollowUpMessage === "function") {
      Promise.resolve(o.sendFollowUpMessage({ prompt: text })).catch(function () { hint("Type this in the chat: " + text); });
      return;
    }
    request("ui/message", { role: "user", content: [{ type: "text", text: text }] })
      .catch(function (err) {
        if (err && (err.code === "TIMEOUT" || err.code === "NO_HOST")) throw err;
        return request("ui/message", { role: "user", content: { type: "text", text: text } });
      })
      .catch(function () { hint("Type this in the chat: " + text); });
  }

  /** The order button's data from a result's _meta. Hosts wrap the result differently, so look in each place. */
  function keepTap(r) {
    if (!r || typeof r !== "object") return;
    [r, r._meta, r.call_tool_result && r.call_tool_result._meta, r.mcp_tool_result && r.mcp_tool_result._meta].forEach(function (m) {
      var t = m && m["${TAP_META}"];
      if (t && t.checkout_id && t.tap_token) tap = t;
    });
  }

  /** A tool call made by the card after the buyer's tap, not by the model. Resolves with the structuredContent. */
  function callTool(name, args) {
    var o = window.openai;
    var call = o && typeof o.callTool === "function" ? Promise.resolve(o.callTool(name, args)) : request("tools/call", { name: name, arguments: args });
    return call.then(function (r) {
      var data = r && (r.structuredContent || (r.result && r.result.structuredContent));
      if (!data || typeof data !== "object") throw { code: "NO_RESULT" };
      return data;
    });
  }

  function openLink(url) {
    var u = https(url);
    if (!u) return;
    var o = window.openai;
    if (o && typeof o.openExternal === "function") { o.openExternal({ href: u, redirectUrl: false }); return; }
    request("ui/open-link", { url: u }).catch(function () { window.open(u, "_blank", "noopener"); });
  }

  function resized() {
    if (!ready) return;
    var r = app.getBoundingClientRect();
    var size = Math.ceil(r.width) + "x" + Math.ceil(r.height);
    if (size === lastSize) return;
    lastSize = size;
    post({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { width: Math.ceil(r.width), height: Math.ceil(r.height) } });
  }

  // ---------------------------------------------------------------- views
  function show(data) {
    if (!data || typeof data !== "object") return;
    var key;
    try { key = JSON.stringify([data, tap]); } catch (e) { key = String(Date.now()); }
    if (key === lastKey) return;
    lastKey = key;
    app.textContent = "";
    var view = data.error ? errorView(data)
      : Array.isArray(data.results) ? productsView(data.results, data.message)
      : Array.isArray(data.recommendations) ? productsView(data.recommendations, null)
      : Array.isArray(data.carts) ? cartsView(data.carts)
      : data.cart && data.cart.cart_id ? cartView(data.cart, data.message)
      : data.cart_id && Array.isArray(data.lines) ? cartView(data, null)
      : data.checkout_id ? checkoutView(data)
      : data.product_id && Array.isArray(data.variants) ? productView(data)
      : null;
    if (view) app.appendChild(view);
    resized();
  }

  function errorView(d) { return add(el("div", "panel"), el("div", "err", str(d.error))); }

  function productsView(list, message) {
    var wrap = el("div");
    var items = list.filter(function (p) { return p && p.product_id; }).slice(0, 10);
    if (!items.length) return add(wrap, el("p", "muted", message || "No matching products."));
    var stores = {};
    items.forEach(function (p) { if (p.store && p.store.name) stores[p.store.name] = true; });
    var oneStore = Object.keys(stores).length === 1 ? Object.keys(stores)[0] : null;
    if (oneStore) add(wrap, el("p", "store", oneStore));
    var row = el("div", "row");
    items.forEach(function (p) {
      var body = add(el("div", "body"), el("div", "title", p.title), el("div", "price", p.price_text));
      if (!oneStore && p.store) add(body, el("div", "muted", p.store.name));
      if (p.available === false) add(body, el("div", "muted err", "Out of stock"));
      else add(body, button("Buy", true, function () { chooseProduct(p); }));
      row.appendChild(add(el("div", "card"), picture(p.image, p.title, "pic"), body));
    });
    return add(wrap, row);
  }

  function chooseProduct(p) {
    var vs = Array.isArray(p.variants) ? p.variants : [];
    if (vs.length === 1 && vs[0] && vs[0].variant_id && vs[0].available !== false) {
      say("Add 1 x " + clean(p.title) + " to my cart (variant_id " + vs[0].variant_id + ").");
    } else {
      say("I want to buy " + clean(p.title) + (p.store ? " from " + clean(p.store.name) : "") + ". Show me its sizes and options (product_id " + p.product_id + ").");
    }
  }

  function variantLabel(v) {
    var opts = Array.isArray(v.options) ? v.options.map(function (o) { return o && o.value; }).filter(Boolean).join(" / ") : "";
    return opts || (v.title && v.title !== "Default Title" ? v.title : "Standard");
  }

  function productView(p) {
    var first = Array.isArray(p.images) ? p.images[0] : null;
    var src = typeof first === "string" ? first : first && first.url;
    var vs = p.variants.filter(function (v) { return v && v.variant_id; }).slice(0, 30);
    var info = add(el("div"), el("div", "title", p.title), p.store ? el("div", "muted", p.store.name) : null);
    if (vs.length === 1) add(info, el("div", "price", vs[0].price_text));
    var panel = add(el("div", "panel"), add(el("div", "detail"), src ? picture(src, p.title, "thumb") : null, info));
    if (!vs.length) return add(panel, el("p", "muted", "No options are available."));
    var add1 = function (v) { say("Add 1 x " + clean(p.title) + " (" + clean(variantLabel(v)) + ") to my cart (variant_id " + v.variant_id + ")."); };
    if (vs.length === 1) {
      var only = button("Add to cart", true, function () { add1(vs[0]); });
      if (vs[0].available === false) { only.disabled = true; only.textContent = "Out of stock"; }
      return add(panel, add(el("div", "actions"), only));
    }
    var chips = el("div", "chips");
    vs.forEach(function (v) {
      var b = button(variantLabel(v) + (v.price_text ? " · " + v.price_text : ""), false, function () { add1(v); });
      if (v.available === false) { b.disabled = true; b.title = "Out of stock"; }
      chips.appendChild(b);
    });
    return add(panel, el("p", "muted", "Choose an option to add it to your cart:"), chips);
  }

  function cartsView(carts) {
    var wrap = el("div");
    carts.forEach(function (c) { if (c && c.cart_id) wrap.appendChild(cartView(c, null)); });
    return wrap;
  }

  function cartView(c, message) {
    var panel = add(el("div", "panel"), el("p", "store", (c.store && c.store.name ? c.store.name + " · " : "") + "Your cart"));
    (Array.isArray(c.lines) ? c.lines : []).forEach(function (l) {
      var variant = l.variant_title && l.variant_title !== "Default Title" ? l.variant_title + " · " : "";
      var left = add(el("div"), el("div", "", l.product_title), el("div", "muted", variant + "Qty " + str(l.quantity)));
      add(panel, add(el("div", "line"), left, el("div", "price", l.line_total_text)));
    });
    add(panel, sum("Subtotal", c.subtotal_text, "total"));
    if (Array.isArray(c.warnings) && c.warnings.length) add(panel, el("p", "muted err", c.warnings.join(" ")));
    if (message) add(panel, el("p", "muted", message));
    if (c.item_count > 0 && (c.status === undefined || c.status === "OPEN")) {
      var actions = el("div", "actions");
      if (c.currency === "INR") add(actions, button("Cash on Delivery", true, function () { say("I want to pay Cash on Delivery for cart " + c.cart_id + "."); }));
      add(actions, button("Pay online", c.currency !== "INR", function () { say("I want to pay online for cart " + c.cart_id + "."); }));
      add(panel, actions);
    }
    return panel;
  }

  function checkoutView(k) {
    var panel = add(el("div", "panel"), k.store && k.store.name ? el("p", "store", k.store.name) : null);
    if (k.order && k.order.name) {
      add(panel, el("div", "ok", "Order placed ✓"), el("div", "title", "Order " + k.order.name));
      add(panel, sum(k.method === "cod" ? "Pay on delivery" : "Total", k.total_text, "total"));
      add(panel, add(el("div", "actions"), button("Track order", false, function () { say("Track my order " + clean(k.order.name) + " (checkout " + k.checkout_id + ")."); })));
      return panel;
    }
    if (k.status === "CANCELLED" || k.status === "FAILED" || k.status === "EXPIRED") {
      return add(panel, el("div", "err", k.status === "FAILED" ? "The order could not be placed." : "This checkout is closed."));
    }
    var b = k.breakdown;
    if (b) add(panel, sum("Subtotal", b.subtotal_text), sum("Shipping", b.shipping_text), sum("Tax", b.tax_text));
    add(panel, sum(k.method === "cod" ? "Pay on delivery" : "Total", k.total_text, "total"));

    if (k.method === "cod" && k.status === "AWAITING_CONFIRMATION") {
      if (tap && tap.checkout_id === k.checkout_id) return tapView(k, panel, tap);
      // The code is typed on our own page, never in the chat or in this card.
      var to = k.otp && k.otp.sent_to ? " to " + k.otp.sent_to : "";
      add(panel, el("p", "", "We sent a 6-digit code" + to + ". Enter it on the confirmation page to place your order."));
      var page = https(k.confirm_url);
      add(panel, add(el("div", "actions"),
        page ? button("Enter code and place order", true, function () { openLink(page); }, true) : null,
        button("I placed the order", false, function () { say("I confirmed the order on the page. Show me its status (checkout " + k.checkout_id + ")."); }),
        button("Cancel", false, function () { say("Cancel checkout " + k.checkout_id + "."); })));
      return panel;
    }
    var url = https(k.checkout_url) || https(k.payment_url);
    if (k.status === "COMPLETED") add(panel, el("div", "ok", "Paid ✓"));
    else if (url) add(panel, add(el("div", "actions"), button("Pay on the store's secure page", true, function () { openLink(url); }, true)));
    return panel;
  }

  /** The buyer checks the details and places the order here. */
  function tapView(k, panel, t) {
    add(panel, el("p", "muted", "Deliver to: " + str(t.deliver_to)));
    add(panel, el("p", "", "Check the details. The store may call you before it sends the order."));
    var note = el("p", "muted"), backup = el("div", "actions");
    var place = button("Place order", true, function () {
      note.className = "muted"; note.textContent = "Placing your order…"; resized();
      callTool("place_cod_order", { checkout_id: k.checkout_id, tap_token: t.tap_token }).then(function (r) {
        if (r.error) { note.className = "err"; note.textContent = str(r.error); resized(); return; }
        show(r);
        if (r.order && r.order.name) say("I tapped Place order on the card. Order " + clean(r.order.name) + " is placed (checkout " + k.checkout_id + ").");
      }, function () {
        // The host stopped the call or the answer got lost. A second tap never makes a second order.
        place.disabled = false;
        note.className = "err"; note.textContent = "We got no answer. Tap Place order again, or use one of these:";
        backup.textContent = "";
        var page = https(k.confirm_url);
        add(backup,
          button("Check order status", false, function () { say("Is my order placed? (checkout " + k.checkout_id + ")"); }, true),
          page ? button("Confirm with a code", false, function () { openLink(page); }, true) : null);
        resized();
      });
    });
    return add(panel, add(el("div", "actions"), place, button("Cancel", false, function () { say("Cancel checkout " + k.checkout_id + "."); })), note, backup);
  }

  // ---------------------------------------------------------------- start
  if (window.ResizeObserver) new ResizeObserver(resized).observe(app);

  var o = window.openai;
  if (o) {
    theme(o.theme);
    keepTap(o.toolResponseMetadata);
    if (o.toolOutput) show(o.toolOutput);
    window.addEventListener("openai:set_globals", function (e) {
      var g = e && e.detail && e.detail.globals;
      if (!g) return;
      if (g.theme) theme(g.theme);
      keepTap(g.toolResponseMetadata);
      if (g.toolOutput || g.toolResponseMetadata) show(g.toolOutput || o.toolOutput);
    });
  }

  if (hasHost) {
    var info = { name: "miracle-commerce-cards", version: "1.0.0" };
    request("ui/initialize", { protocolVersion: "2026-01-26", appInfo: info, clientInfo: info, appCapabilities: {} })
      .then(function (r) {
        if (r && r.hostContext) theme(r.hostContext.theme);
        ready = true;
        post({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
        resized();
      })
      .catch(function () { ready = true; resized(); });
  }
})();
</script>
</body>
</html>
`;
