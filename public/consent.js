// Cookie choice + Meta Pixel for bizgauge.shop
// - EU/EEA, UK and Switzerland: nothing from Meta loads until the visitor clicks Accept.
// - Everywhere else: the Pixel loads by default; "Cookie settings" lets visitors turn it off.
// - Never loads in browsers marked as internal (bizgauge.shop/?internal=1).
(function () {
  var PIXEL_ID = "1487898430098363";
  var KEY = "bg_consent"; // "granted" or "denied", kept for 6 months
  var flags = window.BG || { eu: true, internal: false }; // set by the site; if missing, ask first
  var page = document.body.getAttribute("data-page") || "";

  function getChoice() {
    var m = document.cookie.match(/(?:^|;\s*)bg_consent=(granted|denied)/);
    return m ? m[1] : "";
  }
  function setChoice(v) {
    document.cookie = KEY + "=" + v + "; Path=/; Max-Age=" + 60 * 60 * 24 * 182 + "; SameSite=Lax; Secure";
  }

  var loaded = false;
  function loadPixel() {
    if (loaded || flags.internal) return;
    loaded = true;
    !function (f, b, e, v, n, t, s) {
      if (f.fbq) return; n = f.fbq = function () { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments); };
      if (!f._fbq) f._fbq = n; n.push = n; n.loaded = !0; n.version = "2.0"; n.queue = []; t = b.createElement(e); t.async = !0;
      t.src = v; s = b.getElementsByTagName(e)[0]; s.parentNode.insertBefore(t, s);
    }(window, document, "script", "https://connect.facebook.net/en_US/fbevents.js");
    window.fbq("set", "autoConfig", false, PIXEL_ID); // no automatic button-click events, only the ones below
    window.fbq("init", PIXEL_ID);
    var eid = flags.eid || "";
    window.fbq("track", "PageView", {}, eid ? { eventID: eid + ".pv" } : {});
    if (page === "start") window.fbq("track", "ViewContent", { content_name: "Early access" }, eid ? { eventID: eid + ".vc" } : {});
  }

  // Used by the sign-up form. Does nothing unless the Pixel is allowed and loaded.
  window.bgTrack = function (event, params, opts) {
    if (loaded && window.fbq) window.fbq("track", event, params || {}, opts || {});
  };

  // ---- banner ----
  var css = ".ck{position:fixed;left:16px;right:16px;bottom:16px;z-index:1000;max-width:560px;margin:0 auto;background:#fff;border:2px solid #12161C;border-radius:16px;box-shadow:0 5px 0 #12161C;padding:18px 20px;font-family:Figtree,system-ui,sans-serif;color:#12161C}"
    + ".ck p{margin:0 0 14px;font-size:15px;line-height:1.55;color:#353D47}.ck b{color:#12161C}.ck a{color:#1F8A5B;font-weight:600}"
    + ".ck .ckb{display:flex;gap:10px;flex-wrap:wrap}.ck button{flex:1 1 140px;font:inherit;font-weight:700;font-size:15px;padding:11px 16px;border-radius:999px;border:2px solid #12161C;cursor:pointer;background:#fff;color:#12161C}"
    + ".ck button.ok{background:#1F8A5B;color:#fff}.ck button:focus-visible{outline:3px solid #DCEFE4;outline-offset:2px}";
  function showBanner() {
    if (document.getElementById("ck")) return;
    if (!document.getElementById("ckcss")) {
      var st = document.createElement("style"); st.id = "ckcss"; st.textContent = css; document.head.appendChild(st);
    }
    var d = document.createElement("div");
    d.className = "ck"; d.id = "ck"; d.setAttribute("role", "dialog"); d.setAttribute("aria-label", "Cookie choices");
    d.innerHTML = '<p><b>Cookies.</b> We\'d like to use advertising cookies from Meta to measure how our ads perform. '
      + 'The site works the same either way. See our <a href="/privacy#cookies">Privacy Policy</a>.</p>'
      + '<div class="ckb"><button type="button" class="no">Reject</button><button type="button" class="ok">Accept</button></div>';
    document.body.appendChild(d);
    d.querySelector(".ok").addEventListener("click", function () { setChoice("granted"); d.remove(); loadPixel(); });
    d.querySelector(".no").addEventListener("click", function () {
      var was = loaded; setChoice("denied"); d.remove();
      if (was) location.reload(); // stop the Pixel if it was already running
    });
  }

  // "Cookie settings" links anywhere on the page
  document.addEventListener("click", function (e) {
    var a = e.target.closest && e.target.closest("[data-cookie-settings]");
    if (a) { e.preventDefault(); showBanner(); }
  });

  // Real-person check for our own stats (no cookies, nothing sent to Meta): tells the site once
  // per page that someone scrolled, tapped, typed or moved the mouse with the page open for 2 seconds.
  // Most bots and site scanners never do this, so the stats page leaves them out.
  if (!flags.internal) (function () {
    var start = Date.now(), acted = false, sent = false;
    var evs = ["pointerdown", "pointermove", "touchstart", "wheel", "keydown"];
    function send() {
      if (sent) return; sent = true;
      var body = JSON.stringify({ path: location.pathname, ms: Date.now() - start });
      try {
        if (!(navigator.sendBeacon && navigator.sendBeacon("/api/human", new Blob([body], { type: "application/json" }))))
          fetch("/api/human", { method: "POST", body: body, keepalive: true, headers: { "content-type": "application/json" } });
      } catch (e) {}
    }
    function on(e) {
      if (acted || !e.isTrusted) return;
      acted = true;
      evs.forEach(function (t) { removeEventListener(t, on, true); });
      var wait = 2000 - (Date.now() - start);
      if (wait <= 0) send(); else setTimeout(send, wait);
    }
    evs.forEach(function (t) { addEventListener(t, on, { capture: true, passive: true }); });
  })();

  // Time on page for our own stats: counts only while the page is on screen, and pauses after
  // 2 minutes with no scrolling, tapping, typing or mouse movement. Sent when the visitor leaves or switches tab.
  if (!flags.internal) (function () {
    var IDLE = 120000, total = 0, last = Date.now(), lastInput = Date.now();
    var on = document.visibilityState === "visible";
    function tick() {
      var now = Date.now();
      if (on) { var end = Math.min(now, lastInput + IDLE); if (end > last) total += end - last; }
      last = now;
    }
    function flush() {
      tick();
      if (total < 1000) return;
      var body = JSON.stringify({ kind: "time", path: location.pathname, ms: Math.round(total) });
      total = 0;
      try {
        if (!(navigator.sendBeacon && navigator.sendBeacon("/api/human", new Blob([body], { type: "application/json" }))))
          fetch("/api/human", { method: "POST", body: body, keepalive: true, headers: { "content-type": "application/json" } });
      } catch (e) {}
    }
    ["pointerdown", "pointermove", "touchstart", "wheel", "keydown", "scroll"].forEach(function (t) {
      addEventListener(t, function () { tick(); lastInput = Date.now(); }, { capture: true, passive: true });
    });
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") { flush(); on = false; }
      else { tick(); on = true; lastInput = Date.now(); }
    });
    addEventListener("pagehide", flush);
  })();

  if (flags.internal) return;
  var choice = getChoice();
  if (choice === "granted") loadPixel();
  else if (choice === "denied") { /* respect it */ }
  else if (flags.eu) showBanner();
  else loadPixel();
})();
