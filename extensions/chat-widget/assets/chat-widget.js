/* Miracle AI Commerce: store chat (theme app embed).
   Talks only to the app proxy /apps/miracle-commerce/chat (Shopify signs every request).
   Flow: message → products → add to cart → cart → pay online / payment link / Cash on Delivery (+ one-time code).
   All text is set with textContent: nothing from the server is ever inserted as HTML. */
(function () {
  "use strict";
  var root = document.getElementById("miracle-commerce-chat");
  if (!root || root.getAttribute("data-ready")) return;
  root.setAttribute("data-ready", "1");

  var API = root.getAttribute("data-api") || "/apps/miracle-commerce/chat";
  var SHOP = root.getAttribute("data-shop") || location.host;
  var COLOR = root.getAttribute("data-color") || "#1a5fd0";
  var KEY = "mcc:" + SHOP;
  if (root.getAttribute("data-position") === "left") root.className = "mcc-left";

  var cfg = null;
  var T = {};
  var convId = null;
  var history = [];
  try {
    var saved = JSON.parse(sessionStorage.getItem(KEY) || "null");
    if (saved) {
      convId = saved.c || null;
      history = saved.h || [];
    }
  } catch (e) {
    // Storage blocked or old data: start a new chat.
  }

  function persist() {
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ c: convId, h: history.slice(-30) }));
    } catch (e) {
      // Storage full or blocked: the chat still works, it is just not kept across pages.
    }
  }
  function remember(entry) {
    history.push(entry);
    persist();
  }

  // ---------------------------------------------------------------- helpers
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  }
  function button(text, onClick, plain) {
    var b = el("button", plain ? "mcc-link" : "mcc-btn", text);
    b.type = "button";
    if (!plain) b.style.background = COLOR;
    if (onClick) b.addEventListener("click", onClick);
    return b;
  }
  function safeUrl(u) {
    u = String(u || "");
    return u.indexOf("https://") === 0 || (u.charAt(0) === "/" && u.charAt(1) !== "/") ? u : "";
  }
  function linkButton(text, url) {
    var a = el("a", "mcc-btn mcc-wide", text);
    a.style.background = COLOR;
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener";
    return a;
  }
  function line(label, value, cls) {
    var r = el("div", "mcc-line" + (cls ? " " + cls : ""));
    r.appendChild(el("span", null, label));
    r.appendChild(el("span", null, value));
    return r;
  }
  function field(label, control) {
    var l = el("label", "mcc-field");
    l.appendChild(el("span", "mcc-label", label));
    l.appendChild(control);
    return l;
  }
  function input(name, type, max) {
    var i = el("input", "mcc-input");
    i.name = name;
    i.type = type || "text";
    if (max) i.maxLength = max;
    return i;
  }
  function errorBox() {
    var e = el("div", "mcc-error");
    e.setAttribute("role", "alert");
    return e;
  }

  // ---------------------------------------------------------------- shell
  // chat-loader.js drew a placeholder button and loaded this file: replace it with the real one.
  var placeholder = root.querySelector(".mcc-launch");
  if (placeholder) placeholder.remove();
  var launch = button(root.getAttribute("data-button") || "Chat");
  launch.className = "mcc-launch";
  launch.setAttribute("aria-label", "Open shopping chat");

  var panel = el("div", "mcc-panel");
  panel.hidden = true;
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", root.getAttribute("data-title") || "Shopping assistant");
  var head = el("div", "mcc-head");
  head.style.background = COLOR;
  var title = el("span", null, root.getAttribute("data-title") || "Shopping assistant");
  var closeBtn = el("button", "mcc-close", "×");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Close chat");
  head.appendChild(title);
  head.appendChild(closeBtn);
  var log = el("div", "mcc-log");
  log.setAttribute("aria-live", "polite");
  var bar = el("form", "mcc-bar");
  var text = input("message", "text", 500);
  text.autocomplete = "off";
  var sendBtn = button("Send");
  sendBtn.type = "submit";
  bar.appendChild(text);
  bar.appendChild(sendBtn);
  panel.appendChild(head);
  panel.appendChild(log);
  panel.appendChild(bar);
  root.appendChild(panel);
  root.appendChild(launch);

  function scroll() {
    log.scrollTop = log.scrollHeight;
  }
  function busy(on) {
    text.disabled = on;
    sendBtn.disabled = on;
  }

  launch.addEventListener("click", function () {
    panel.hidden = false;
    launch.hidden = true;
    if (!cfg) loadConfig();
    else text.focus();
  });
  closeBtn.addEventListener("click", function () {
    panel.hidden = true;
    launch.hidden = false;
  });
  // The shopper clicked the loader's button: open straight away.
  if (root.getAttribute("data-open") === "1") {
    root.removeAttribute("data-open");
    launch.click();
  }

  // ---------------------------------------------------------------- server
  function call(payload) {
    var opts = { credentials: "same-origin", headers: { Accept: "application/json" } };
    if (payload) {
      opts.method = "POST";
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(payload);
    }
    return fetch(API, opts)
      .then(function (r) {
        return r.json();
      })
      .catch(function () {
        return { ok: false, message: T.error || "Something went wrong. Please try again." };
      });
  }
  function callTool(name, args) {
    return call({ type: "tool", tool: name, args: args, conversation_id: convId }).then(function (r) {
      if (r && r.conversation_id) {
        convId = r.conversation_id;
        persist();
      }
      return r;
    });
  }

  function loadConfig() {
    var wait = typing();
    call(null).then(function (c) {
      wait.remove();
      if (!c || !c.ok) {
        say("bot", (c && c.message) || "Chat is not available right now.", false);
        bar.hidden = true;
        return;
      }
      cfg = c;
      T = c.texts || {};
      text.placeholder = T.placeholder || "";
      sendBtn.textContent = T.send || "Send";
      if (c.assistant_name && !root.getAttribute("data-title")) title.textContent = c.assistant_name;
      if (history.length) replay();
      else say("bot", c.language === "hinglish" ? "Namaste! Bataiye aapko kya chahiye." : "Hi! What are you looking for today?", false);
      text.focus();
    });
  }

  function replay() {
    history.forEach(function (h) {
      if (h.cards) h.cards.forEach(renderCard);
      else if (h.t) say(h.w, h.t, false);
    });
  }

  // ---------------------------------------------------------------- messages
  function say(who, msg, keep) {
    if (!msg) return null;
    var m = el("div", "mcc-msg mcc-" + who, msg);
    log.appendChild(m);
    scroll();
    if (keep !== false) remember({ w: who, t: msg });
    return m;
  }
  function typing() {
    var m = el("div", "mcc-msg mcc-bot mcc-typing", "…");
    log.appendChild(m);
    scroll();
    return m;
  }
  /** Cards are kept for the next page view, but never one-time codes. */
  function keepable(cards) {
    return JSON.parse(
      JSON.stringify(cards, function (k, v) {
        return k === "otp" ? undefined : v;
      }),
    );
  }
  function showCards(cards) {
    if (!cards || !cards.length) return;
    cards.forEach(renderCard);
    remember({ cards: keepable(cards) });
  }
  function handle(r, wait) {
    if (wait) wait.remove();
    if (r && r.conversation_id) {
      convId = r.conversation_id;
      persist();
    }
    if (!r || !r.ok) {
      say("bot", (r && r.message) || T.error);
      if (r && r.code === "PRICE_CHANGED" && r.details && r.details.cart) showCards([{ type: "cart", cart: r.details.cart }]);
      return false;
    }
    if (r.reply) say("bot", r.reply);
    showCards(r.cards);
    return true;
  }
  function tool(name, args) {
    var wait = typing();
    return callTool(name, args).then(function (r) {
      handle(r, wait);
      return r;
    });
  }
  function addToCart(variantId) {
    var wait = typing();
    call({ type: "add_to_cart", variant_id: variantId, quantity: 1, conversation_id: convId }).then(function (r) {
      handle(r, wait);
    });
  }

  bar.addEventListener("submit", function (e) {
    e.preventDefault();
    var msg = text.value.trim();
    if (!msg) return;
    text.value = "";
    say("user", msg);
    busy(true);
    var wait = typing();
    call({ type: "message", message: msg, conversation_id: convId }).then(function (r) {
      busy(false);
      handle(r, wait);
      text.focus();
    });
  });

  // ---------------------------------------------------------------- cards
  function renderCard(c) {
    if (!c || !c.type) return;
    if (c.type === "products") renderProducts(c.items || []);
    else if (c.type === "product") renderVariants(c.product || {});
    else if (c.type === "cart") renderCart(c.cart || {});
    else if (c.type === "checkout") renderCheckout(c.checkout || {});
    else if (c.type === "order") renderOrder(c.order || {});
    else if (c.type === "policies") renderPolicies(c.data || {});
    else if (c.type === "comparison") renderComparison(c.data || {});
    else if (c.type === "estimate") renderEstimate(c.data || {});
  }

  function renderProducts(items) {
    var wrap = el("div", "mcc-cards");
    items.forEach(function (p, i) {
      var card = el("div", "mcc-card");
      if (safeUrl(p.image)) {
        var img = el("img", "mcc-img");
        img.src = p.image;
        img.alt = p.title || "";
        img.loading = "lazy";
        card.appendChild(img);
      }
      var info = el("div", "mcc-info");
      var name = el("a", "mcc-name", i + 1 + ". " + (p.title || ""));
      var url = safeUrl(p.url);
      if (url) {
        name.href = url;
        name.target = "_blank";
        name.rel = "noopener";
      }
      info.appendChild(name);
      info.appendChild(el("div", "mcc-price", p.price_text || ""));
      var variants = p.variants || [];
      if (!p.available || !variants.length) info.appendChild(el("div", "mcc-note", T.outOfStock));
      else if (variants.length === 1)
        info.appendChild(
          button(T.add, function () {
            addToCart(variants[0].variant_id);
          }),
        );
      else
        info.appendChild(
          button(T.options, function () {
            tool("get_product_variants", { product_id: p.product_id, only_available: true });
          }),
        );
      card.appendChild(info);
      wrap.appendChild(card);
    });
    log.appendChild(wrap);
    scroll();
  }

  function renderVariants(p) {
    var box = el("div", "mcc-box");
    box.appendChild(el("div", "mcc-title", p.title || ""));
    (p.variants || []).forEach(function (v) {
      var row = el("div", "mcc-row");
      row.appendChild(el("span", "mcc-grow", v.title === "Default Title" ? p.title : v.title));
      row.appendChild(el("span", "mcc-price", v.price_text || ""));
      if (v.available)
        row.appendChild(
          button(T.add, function () {
            addToCart(v.variant_id);
          }),
        );
      else row.appendChild(el("span", "mcc-note", T.outOfStock));
      box.appendChild(row);
    });
    log.appendChild(box);
    scroll();
  }

  function renderCart(c) {
    var box = el("div", "mcc-box");
    box.appendChild(el("div", "mcc-title", (T.cart || "Cart") + (c.item_count ? " (" + c.item_count + ")" : "")));
    var lines = c.lines || [];
    lines.forEach(function (l) {
      var row = el("div", "mcc-row");
      var name = l.product_title + (l.variant_title && l.variant_title !== "Default Title" ? " – " + l.variant_title : "");
      row.appendChild(el("span", "mcc-grow", name));
      function setQty(n) {
        if (!l.variant_id) return;
        tool("update_cart", { cart_id: c.cart_id, lines: [{ variant_id: l.variant_id, quantity: Math.max(0, Math.min(10, n)) }] });
      }
      var minus = button("−", function () {
        setQty(l.quantity - 1);
      }, true);
      minus.setAttribute("aria-label", T.remove);
      var plus = button("+", function () {
        setQty(l.quantity + 1);
      }, true);
      row.appendChild(minus);
      row.appendChild(el("span", "mcc-q", l.quantity));
      row.appendChild(plus);
      row.appendChild(el("span", "mcc-price", l.line_total_text || ""));
      box.appendChild(row);
    });
    (c.warnings || []).forEach(function (w) {
      box.appendChild(el("div", "mcc-warn", w));
    });
    (c.discount_codes || []).forEach(function (d) {
      box.appendChild(el("div", "mcc-note", d.code + (d.applicable ? " ✓" : " ✗")));
    });
    box.appendChild(line(T.subtotal, c.subtotal_text || "-"));
    if (c.total_text && c.total_text !== c.subtotal_text) box.appendChild(line(T.total, c.total_text, "mcc-total"));

    if (lines.length) {
      // discount code
      var df = el("form", "mcc-inline");
      var code = input("code", "text", 60);
      code.placeholder = T.discount;
      var apply = button(T.apply, null, true);
      apply.type = "submit";
      df.appendChild(code);
      df.appendChild(apply);
      df.addEventListener("submit", function (e) {
        e.preventDefault();
        if (code.value.trim()) tool("apply_discount", { cart_id: c.cart_id, code: code.value.trim() });
      });
      box.appendChild(df);
      // delivery estimate
      var ef = el("form", "mcc-inline");
      var zip = input("zip", "text", 12);
      zip.placeholder = T.pincode;
      zip.autocomplete = "postal-code";
      var check = button(T.estimate, null, true);
      check.type = "submit";
      ef.appendChild(zip);
      ef.appendChild(check);
      ef.addEventListener("submit", function (e) {
        e.preventDefault();
        tool("estimate_shipping", { cart_id: c.cart_id, country: (cfg && cfg.country) || "IN", zip: zip.value.trim() || undefined });
      });
      box.appendChild(ef);
      box.appendChild(
        button(T.checkout, function () {
          choosePayment(c);
        }),
      );
    }
    log.appendChild(box);
    scroll();
  }

  function choosePayment(c) {
    var box = el("div", "mcc-box");
    box.appendChild(el("div", "mcc-title", T.payHow));
    box.appendChild(line(T.total, c.total_text || c.subtotal_text || "", "mcc-total"));
    var pay = (cfg && cfg.payment) || { online: true };
    function start(method) {
      box.remove();
      tool("create_checkout", { cart_id: c.cart_id, payment_method: method, buyer_confirmed: true });
    }
    if (pay.online)
      box.appendChild(
        button(T.payOnline, function () {
          start("online");
        }),
      );
    if (pay.payment_link)
      box.appendChild(
        button(T.payLink, function () {
          start("payment_link");
        }),
      );
    if (pay.cod)
      box.appendChild(
        button(T.cod, function () {
          box.remove();
          codForm(c);
        }),
      );
    box.appendChild(
      button(
        T.cancel,
        function () {
          box.remove();
        },
        true,
      ),
    );
    log.appendChild(box);
    scroll();
  }

  function codForm(c) {
    var f = el("form", "mcc-box");
    f.noValidate = true;
    f.appendChild(el("div", "mcc-title", T.cod));
    var name = input("name", "text", 60);
    name.autocomplete = "name";
    var phone = input("phone", "tel", 14);
    phone.autocomplete = "tel";
    phone.inputMode = "tel";
    var address = input("address", "text", 120);
    address.autocomplete = "address-line1";
    var city = input("city", "text", 50);
    city.autocomplete = "address-level2";
    var state = el("select", "mcc-input");
    var first = el("option", null, T.chooseState);
    first.value = "";
    state.appendChild(first);
    ((cfg && cfg.states) || []).forEach(function (s) {
      var o = el("option", null, s[1]);
      o.value = s[0];
      state.appendChild(o);
    });
    var pin = input("pincode", "text", 6);
    pin.inputMode = "numeric";
    pin.autocomplete = "postal-code";
    var email = input("email", "email", 120);
    email.autocomplete = "email";
    f.appendChild(field(T.name, name));
    f.appendChild(field(T.phone, phone));
    f.appendChild(field(T.address, address));
    f.appendChild(field(T.city, city));
    f.appendChild(field(T.state, state));
    f.appendChild(field(T.pincode, pin));
    f.appendChild(field(T.email, email));
    var err = errorBox();
    f.appendChild(err);
    var row = el("div", "mcc-actions");
    var go = button(T.continue);
    go.type = "submit";
    row.appendChild(go);
    row.appendChild(
      button(
        T.back,
        function () {
          f.remove();
        },
        true,
      ),
    );
    f.appendChild(row);
    f.addEventListener("submit", function (e) {
      e.preventDefault();
      err.textContent = "";
      go.disabled = true;
      callTool("create_checkout", {
        cart_id: c.cart_id,
        payment_method: "cod",
        buyer_confirmed: true,
        cod_details: {
          name: name.value,
          phone: phone.value,
          address: address.value,
          city: city.value,
          state: state.value,
          pincode: pin.value,
          email: email.value || undefined,
        },
      }).then(function (r) {
        go.disabled = false;
        if (!r || !r.ok) {
          err.textContent = (r && r.message) || T.error;
          return;
        }
        f.remove();
        handle(r);
      });
    });
    log.appendChild(f);
    scroll();
    name.focus();
  }

  function renderCheckout(k) {
    var box = el("div", "mcc-box");
    box.appendChild(el("div", "mcc-title", (k.store && k.store.name) || T.checkout));
    if (k.breakdown) {
      box.appendChild(line(T.subtotal, k.breakdown.subtotal_text));
      var ship = k.breakdown.shipping_text;
      box.appendChild(line(T.estimate, ship === "Free" ? T.free : ship === "Calculated at checkout" ? T.atCheckout || ship : ship));
    }
    box.appendChild(line(T.total, k.total_text || "", "mcc-total"));
    var done = k.status === "COMPLETED";
    if (k.method === "online" && !done && safeUrl(k.checkout_url)) box.appendChild(linkButton(T.payNow, k.checkout_url));
    if (k.method === "payment_link" && !done && safeUrl(k.payment_url)) box.appendChild(linkButton(T.payNow, k.payment_url));
    if (k.method === "cod" && k.status === "AWAITING_CONFIRMATION") otpForm(k, box);
    if (k.method === "cod" && done && k.order) {
      var ok = el("div", "mcc-msg mcc-bot mcc-success", (T.orderPlaced || "").replace("{name}", k.order.name).replace("{total}", k.total_text || ""));
      box.appendChild(ok);
    }
    if (k.status === "CANCELLED" || k.status === "EXPIRED") box.appendChild(el("div", "mcc-note", k.next_step || k.status));
    log.appendChild(box);
    scroll();
  }

  function otpForm(k, box) {
    var f = el("form", "mcc-otpform");
    f.noValidate = true;
    if (k.otp && k.otp.sent_to) f.appendChild(el("div", "mcc-note", k.otp.sent_to));
    if (k.otp && k.otp.test_code) f.appendChild(el("div", "mcc-test", (T.testCode || "").replace("{code}", k.otp.test_code)));
    var code = input("otp", "text", 6);
    code.className += " mcc-otp";
    code.inputMode = "numeric";
    code.autocomplete = "one-time-code";
    f.appendChild(field(T.otpLabel, code));
    var err = errorBox();
    f.appendChild(err);
    var row = el("div", "mcc-actions");
    var go = button(T.verify);
    go.type = "submit";
    row.appendChild(go);
    row.appendChild(
      button(
        T.resend,
        function () {
          callTool("confirm_checkout", { checkout_id: k.checkout_id, resend: true }).then(function (r) {
            err.textContent = r && r.ok ? "" : (r && r.message) || T.error;
            if (r && r.ok && r.data && r.data.otp && r.data.otp.test_code) err.textContent = (T.testCode || "").replace("{code}", r.data.otp.test_code);
          });
        },
        true,
      ),
    );
    row.appendChild(
      button(
        T.cancel,
        function () {
          box.remove();
          tool("cancel_checkout", { checkout_id: k.checkout_id });
        },
        true,
      ),
    );
    f.appendChild(row);
    f.addEventListener("submit", function (e) {
      e.preventDefault();
      err.textContent = "";
      go.disabled = true;
      callTool("confirm_checkout", { checkout_id: k.checkout_id, otp: code.value.trim() }).then(function (r) {
        go.disabled = false;
        if (!r || !r.ok) {
          err.textContent = (r && r.message) || T.error;
          return;
        }
        box.remove();
        handle(r);
      });
    });
    box.appendChild(f);
    setTimeout(function () {
      code.focus();
    }, 50);
  }

  function renderOrder(o) {
    var box = el("div", "mcc-box");
    box.appendChild(el("div", "mcc-title", o.order_name || ""));
    if (o.payment_status) box.appendChild(line("Payment", o.payment_status));
    if (o.delivery_status) box.appendChild(line("Delivery", o.delivery_status));
    box.appendChild(line(T.total, o.total_text || "", "mcc-total"));
    (o.items || []).forEach(function (i) {
      box.appendChild(el("div", "mcc-note", i.quantity + " × " + i.title));
    });
    (o.tracking || []).forEach(function (t) {
      var txt = [t.status, t.company, t.number].filter(Boolean).join(" · ");
      if (txt) box.appendChild(el("div", "mcc-note", txt));
      if (safeUrl(t.url)) box.appendChild(linkButton("Track", t.url));
    });
    log.appendChild(box);
    scroll();
  }

  function renderPolicies(d) {
    var box = el("div", "mcc-box");
    (d.policies || []).forEach(function (p) {
      box.appendChild(el("div", "mcc-title", p.title));
      box.appendChild(el("div", "mcc-note", p.summary));
      if (safeUrl(p.url)) {
        var a = el("a", "mcc-name", p.title);
        a.href = p.url;
        a.target = "_blank";
        a.rel = "noopener";
        box.appendChild(a);
      }
    });
    log.appendChild(box);
    scroll();
  }

  function renderComparison(d) {
    var box = el("div", "mcc-box");
    (d.products || []).forEach(function (p) {
      box.appendChild(el("div", "mcc-title", p.title + (d.cheapest_in_stock === p.product_id ? " ★" : "")));
      box.appendChild(line(p.brand || p.store || "", p.price_text || ""));
      if (p.summary) box.appendChild(el("div", "mcc-note", p.summary));
    });
    log.appendChild(box);
    scroll();
  }

  function renderEstimate(d) {
    var box = el("div", "mcc-box");
    box.appendChild(el("div", "mcc-title", T.estimate));
    (d.shipping_options || []).forEach(function (s) {
      box.appendChild(line(s.title, s.price_text));
    });
    if (d.tax_text) box.appendChild(line("Tax", d.tax_text));
    if (d.note) box.appendChild(el("div", "mcc-note", d.note));
    log.appendChild(box);
    scroll();
  }
})();
