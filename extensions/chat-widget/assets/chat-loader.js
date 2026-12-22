/* Miracle AI Commerce: store chat launcher (theme app embed).
   Only this small file loads with every storefront page. It draws the chat button; the chat itself
   (chat-widget.js, ~22 KB) is fetched from the Shopify CDN when a shopper points at, focuses or clicks the
   button ("import on interaction", as Shopify's theme check asks for scripts over 10 KB).
   chat-widget.js then replaces this button with its own and, if the shopper clicked, opens the chat. */
(function () {
  "use strict";
  var root = document.getElementById("miracle-commerce-chat");
  if (!root || root.getAttribute("data-ready") || root.querySelector(".mcc-launch")) return;
  var src = root.getAttribute("data-widget");
  if (!src) return;

  if (root.getAttribute("data-position") === "left") root.className = "mcc-left";
  var launch = document.createElement("button");
  launch.type = "button";
  launch.className = "mcc-launch";
  launch.textContent = root.getAttribute("data-button") || "Chat";
  launch.setAttribute("aria-label", "Open shopping chat");
  launch.style.background = root.getAttribute("data-color") || "#1a5fd0";
  root.appendChild(launch);

  var loading = false;
  function load() {
    if (loading) return;
    loading = true;
    var s = document.createElement("script");
    s.src = src;
    s.async = true;
    s.onerror = function () {
      // CDN or network failure: let the shopper try again.
      loading = false;
      s.remove();
      root.removeAttribute("data-open");
      launch.disabled = false;
      launch.removeAttribute("aria-busy");
    };
    document.head.appendChild(s);
  }

  launch.addEventListener("pointerenter", load);
  launch.addEventListener("focus", load);
  launch.addEventListener("click", function () {
    root.setAttribute("data-open", "1");
    launch.disabled = true;
    launch.setAttribute("aria-busy", "true");
    load();
  });
})();
