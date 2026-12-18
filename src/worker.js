// BizGauge site script.
// - Gives each visitor an anonymous ID and a price tier, kept in a first-party cookie.
// - Shows that tier's price on the homepage.
// - Logs homepage visits and early access page visits (from "Get started"), with ad source tags.
// - Saves early access sign-ups.
// - Serves a private stats page at /stats, for the owner only (Cloudflare Access login).

// ---- Price tiers --------------------------------------------------------
// Set active: true on each tier to include in the test. Visitors are split
// evenly between active tiers and keep the same tier on return visits.
const TIERS = {
  low: { price: 39, active: true },
  mid: { price: 249, active: false },
  high: { price: 1249, active: false },
};

const COOKIE = "bg";        // visitorId.tier
const UTM_COOKIE = "bg_src"; // first ad source a visitor arrived with
const SKIP_COOKIE = "bg_internal"; // set by visiting /?internal=1, stops logging your own visits
const YEAR = 60 * 60 * 24 * 365;
const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|quora link|whatsapp|discord|telegram|vkshare|headless|lighthouse|pingdom|uptime|monitor|curl|wget|python|go-http|node-fetch/i;

// Visitors from these places see the cookie banner before any Meta code loads (EU/EEA, UK, Switzerland).
const CONSENT_COUNTRIES = new Set(["AT","BE","BG","HR","CY","CZ","DK","EE","FI","FR","DE","GR","HU","IE","IT","LV","LT","LU","MT","NL","PL","PT","RO","SK","SI","ES","SE","IS","LI","NO","GB","CH"]);

function needsConsent(request) {
  const cc = String((request.cf && request.cf.country) || "").toUpperCase();
  return !cc || cc.length !== 2 || CONSENT_COUNTRIES.has(cc) || /^(XX|T1|EU)$/.test(cc);
}

function pageFlags(request, internal, eid) {
  const eu = needsConsent(request);
  return `<script>window.BG={eu:${eu ? "true" : "false"},internal:${internal ? "true" : "false"}${eid ? `,eid:"${eid}"` : ""}};</script>`;
}

// ---- Meta Conversions API ---------------------------------------------------
// Sends the same events as the Meta Pixel from our server, so ad blockers can't hide them.
// Same rules as the Pixel: only with consent where it's needed, never for internal browsers.
// Each event shares its ID with the Pixel's copy, so Meta counts it once.
const PIXEL_ID = "1487898430098363";
const GRAPH = "https://graph.facebook.com/v26.0";

function capiAllowed(request, env, c, internal) {
  if (!env.META_CAPI_TOKEN) return false;
  if (internal === undefined ? c[SKIP_COOKIE] === "1" : internal) return false;
  if (c.bg_consent === "denied") return false;
  if (c.bg_consent === "granted") return true;
  return !needsConsent(request);
}

async function sha256hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function capiUser(request, c, vid, email) {
  const u = {
    client_ip_address: request.headers.get("cf-connecting-ip") || undefined,
    client_user_agent: request.headers.get("user-agent") || undefined,
  };
  if (c._fbp) u.fbp = c._fbp;
  let fbc = c._fbc;
  try {
    const id = new URL(request.url).searchParams.get("fbclid");
    if (!fbc && id) fbc = `fb.1.${Date.now()}.${id}`;
  } catch {}
  if (fbc) u.fbc = fbc;
  if (vid) u.external_id = [await sha256hex(vid)];
  if (email) u.em = [await sha256hex(email.trim().toLowerCase())]; // one-way hash, as Meta requires
  return u;
}

// Keeps a short log of Meta's replies (event names, status, reply text; no personal data) to spot problems.
async function capiSend(env, events) {
  if (!events.length) return;
  const body = new URLSearchParams({ data: JSON.stringify(events), access_token: env.META_CAPI_TOKEN });
  let status = 0, text = "";
  try {
    const r = await fetch(`${GRAPH}/${PIXEL_ID}/events`, { method: "POST", body });
    status = r.status;
    text = (await r.text()).slice(0, 400);
  } catch (e) {
    text = String(e).slice(0, 400);
  }
  try {
    await env.DB.prepare("INSERT INTO capi_log (events, status, body) VALUES (?, ?, ?)").bind(events.map((e) => e.event_name).join(","), status, text).run();
    await env.DB.prepare("DELETE FROM capi_log WHERE id <= (SELECT MAX(id) - 200 FROM capi_log)").run();
  } catch {}
}

function withFlags(res, request, internal) {
  if (!(res.headers.get("content-type") || "").includes("text/html")) return res;
  return new HTMLRewriter().on("head", { element(el) { el.prepend(pageFlags(request, internal, ""), { html: true }); } }).transform(res);
}

function clean(v, max = 300) {
  if (typeof v !== "string") return "";
  return v.trim().slice(0, max);
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function cookies(request) {
  const out = {};
  (request.headers.get("cookie") || "").split(";").forEach((p) => {
    const i = p.indexOf("=");
    if (i > 0) {
      try { out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch {}
    }
  });
  return out;
}

function setCookie(name, value, maxAge) {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; SameSite=Lax; Secure; HttpOnly`;
}

function activeTiers() {
  return Object.keys(TIERS).filter((k) => TIERS[k].active);
}

function formatPrice(n) {
  return "$" + n.toLocaleString("en-US");
}

// Reads the visitor's ID and tier, or makes new ones. Reassigns the tier if it was switched off.
function visitor(c) {
  let [vid, tier] = (c[COOKIE] || "").split(".");
  let changed = false;
  if (!vid || !/^[a-z0-9]{8,32}$/.test(vid)) {
    vid = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    changed = true;
  }
  const act = activeTiers();
  if (!tier || !act.includes(tier)) {
    tier = act[Math.floor(Math.random() * act.length)] || "low";
    changed = true;
  }
  return { vid, tier, changed };
}

function device(ua) {
  if (/ipad|tablet/i.test(ua)) return "tablet";
  if (/mobi|iphone|android/i.test(ua)) return "mobile";
  return "desktop";
}

function refHost(request, selfHost) {
  try {
    const h = new URL(request.headers.get("referer") || "").hostname;
    return h && h !== selfHost ? h.slice(0, 120) : "";
  } catch {
    return "";
  }
}

function parseSrc(str) {
  const out = {};
  try {
    const o = JSON.parse(str || "{}");
    UTM_KEYS.concat("referrer").forEach((k) => (out[k] = clean(o[k] || "", 150)));
  } catch {}
  return out;
}

// Fallback for browsers that don't keep our cookie (private windows, some scanners):
// a one-way code made from IP address + browser details + a random value that
// changes every day and is then deleted. It can't be turned back into an IP address,
// and the same person gets a different code each day.
async function dailySalt(env) {
  const day = new Date().toISOString().slice(0, 10);
  let row = await env.DB.prepare("SELECT value FROM salts WHERE day = ?").bind(day).first();
  if (!row) {
    const v = crypto.randomUUID() + crypto.randomUUID();
    await env.DB.prepare("INSERT OR IGNORE INTO salts (day, value) VALUES (?, ?)").bind(day, v).run();
    await env.DB.prepare("DELETE FROM salts WHERE day < ?").bind(new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 10)).run();
    row = await env.DB.prepare("SELECT value FROM salts WHERE day = ?").bind(day).first();
  }
  return row.value;
}

async function fingerprint(env, request) {
  const ip = request.headers.get("cf-connecting-ip") || "";
  const ua = request.headers.get("user-agent") || "";
  const salt = await dailySalt(env);
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(salt + "|" + ip + "|" + ua));
  return [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function logEvent(env, e) {
  await env.DB.prepare(
    `INSERT INTO events (vid, variant, price, type, path, detail, utm_source, utm_medium, utm_campaign, utm_content, utm_term, referrer, country, device, fp)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(e.vid, e.tier, String(TIERS[e.tier] ? TIERS[e.tier].price : ""), e.type, e.path, e.detail || "",
      e.src.utm_source || "", e.src.utm_medium || "", e.src.utm_campaign || "", e.src.utm_content || "", e.src.utm_term || "",
      e.src.referrer || "", e.country || "", e.device || "", e.fp || "")
    .run();
}

// ---- Pages ------------------------------------------------------------

async function servePage(request, env, ctx) {
  const url = new URL(request.url);
  const c = cookies(request);
  const ua = request.headers.get("user-agent") || "";
  let { vid, tier, changed } = visitor(c);
  const headersOut = [];
  const isBot = BOT.test(ua);

  // No cookie yet: if the same browser already visited today without keeping the cookie,
  // reuse that visitor's ID and price so they count once and see the same price.
  let fp = "";
  try {
    fp = await fingerprint(env, request);
    if (changed && !c[COOKIE] && !isBot) {
      const prev = await env.DB.prepare("SELECT vid, variant FROM events WHERE fp = ? ORDER BY id DESC LIMIT 1").bind(fp).first();
      if (prev && prev.vid && TIERS[prev.variant] && TIERS[prev.variant].active) {
        vid = prev.vid;
        tier = prev.variant;
      }
    }
  } catch {}
  if (changed) headersOut.push(setCookie(COOKIE, `${vid}.${tier}`, YEAR));

  // Your own visits: /?internal=1 turns logging off in this browser, /?internal=0 turns it back on.
  let internal = c[SKIP_COOKIE] === "1";
  if (url.searchParams.get("internal") === "1") { internal = true; headersOut.push(setCookie(SKIP_COOKIE, "1", YEAR)); }
  if (url.searchParams.get("internal") === "0") { internal = false; headersOut.push(setCookie(SKIP_COOKIE, "0", 0)); }

  // Ad source: keep the first one a visitor arrives with.
  let src = parseSrc(c[UTM_COOKIE]);
  const hasUtm = UTM_KEYS.some((k) => url.searchParams.get(k));
  const ref = refHost(request, url.hostname);
  if (!c[UTM_COOKIE] && (hasUtm || ref)) {
    src = {};
    UTM_KEYS.forEach((k) => (src[k] = clean(url.searchParams.get(k) || "", 150)));
    src.referrer = ref;
    headersOut.push(setCookie(UTM_COOKIE, JSON.stringify(src), 60 * 60 * 24 * 90));
  }

  const isDoc = request.method === "GET" && (request.headers.get("sec-fetch-dest") || "document") === "document";
  const eid = crypto.randomUUID().replace(/-/g, "").slice(0, 20);
  if (isDoc && !internal && !isBot && capiAllowed(request, env, c, internal)) {
    const isStart = url.pathname.startsWith("/start");
    const t = Math.floor(Date.now() / 1000);
    ctx.waitUntil((async () => {
      const user_data = await capiUser(request, c, vid);
      const ev = [{ event_name: "PageView", event_time: t, event_id: eid + ".pv", action_source: "website", event_source_url: url.toString(), user_data }];
      if (isStart) ev.push({ event_name: "ViewContent", event_time: t, event_id: eid + ".vc", action_source: "website", event_source_url: url.toString(), user_data, custom_data: { content_name: "Early access" } });
      await capiSend(env, ev);
    })());
  }
  if (isDoc && !internal && !isBot) {
    const isStart = url.pathname.startsWith("/start");
    ctx.waitUntil(
      logEvent(env, {
        vid, tier, src, fp,
        type: isStart ? "get_started" : "view",
        path: url.pathname,
        detail: isStart ? clean(url.searchParams.get("from") || "", 40) : "",
        country: clean((request.cf && request.cf.country) || "", 8),
        device: device(ua),
      }).catch(() => {})
    );
  }

  const res = await env.ASSETS.fetch(request);
  const price = formatPrice((TIERS[tier] || TIERS.low).price);
  const origin = url.origin;
  let out = res;
  if ((res.headers.get("content-type") || "").includes("text/html")) {
    out = new HTMLRewriter()
      .on("head", { element(el) { el.prepend(pageFlags(request, internal, eid), { html: true }); } })
      .on("[data-price]", { element(el) { el.setInnerContent(price); } })
      .on('meta[property="og:image"], meta[name="twitter:image"]', { element(el) { el.setAttribute("content", origin + "/og.png?v=2"); } })
      .on('meta[property="og:url"]', { element(el) { el.setAttribute("content", origin + url.pathname); } })
      .transform(res);
  }
  const h = new Headers(out.headers);
  h.set("cache-control", "no-store");
  headersOut.forEach((v) => h.append("set-cookie", v));
  return new Response(out.body, { status: out.status, headers: h });
}

// ---- Real-person check -------------------------------------------------
// consent.js calls this once per page, after a real scroll, tap, key press or mouse movement
// with the page open for at least 2 seconds. Most bots and site scanners never do that,
// so the stats page only counts visitors who have this mark.

async function human(request, env) {
  const none = new Response(null, { status: 204 });
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return new Response(null, { status: 403 });
  const c = cookies(request);
  const ua = request.headers.get("user-agent") || "";
  if (c[SKIP_COOKIE] === "1" || BOT.test(ua)) return none;
  let body = {};
  try { body = await request.json(); } catch {}
  const isTime = body.kind === "time";
  const ms = Math.round(Number(body.ms) || 0);
  if (isTime && (ms < 1000 || ms > 1800000)) return none; // under 1s or over 30 min in one report: ignore
  try {
    let [vid, tier] = (c[COOKIE] || "").split(".");
    const fp = await fingerprint(env, request);
    if (!vid || !/^[a-z0-9]{8,32}$/.test(vid)) {
      // Browser that does not keep cookies: use the visitor matched earlier today.
      const prev = await env.DB.prepare("SELECT vid, variant FROM events WHERE fp = ? ORDER BY id DESC LIMIT 1").bind(fp).first();
      if (!prev) return none;
      vid = prev.vid; tier = prev.variant;
    }
    if (!isTime) {
      const seen = await env.DB.prepare("SELECT 1 FROM events WHERE vid = ? AND type = 'human' LIMIT 1").bind(vid).first();
      if (seen) return none;
    }
    // Copy the visitor's ad source and details from their first visit.
    const first = await env.DB.prepare("SELECT * FROM events WHERE vid = ? ORDER BY id LIMIT 1").bind(vid).first();
    if (!first) return none;
    await logEvent(env, {
      vid, tier: first.variant || tier, fp, type: isTime ? "time" : "human",
      path: clean(body.path || "", 60), detail: String(ms),
      src: { utm_source: first.utm_source, utm_medium: first.utm_medium, utm_campaign: first.utm_campaign,
        utm_content: first.utm_content, utm_term: first.utm_term, referrer: first.referrer },
      country: first.country, device: first.device,
    });
  } catch {}
  return none;
}

// ---- Sign-ups ----------------------------------------------------------

async function signup(request, env, ctx) {
  if (request.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405);
  let data;
  try {
    data = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid request" }, 400);
  }
  if (clean(data.company_url)) return json({ ok: true }); // hidden field; bots tend to fill it in

  const name = clean(data.name, 120);
  const email = clean(data.email, 200).toLowerCase();
  if (!name) return json({ ok: false, error: "Please add your name." }, 400);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ ok: false, error: "Please check your email address." }, 400);

  const c = cookies(request);
  const [vid, tierRaw] = (c[COOKIE] || "").split(".");
  const tier = TIERS[tierRaw] ? tierRaw : "";
  const src = parseSrc(c[UTM_COOKIE]);
  const platforms = Array.isArray(data.platforms) ? data.platforms.map((p) => clean(p, 40)).filter(Boolean).join(", ") : "";
  const priceSeen = tier ? String(TIERS[tier].price) : clean(data.price_seen, 20);

  await env.DB.prepare(
    `INSERT INTO signups (name, email, business_name, website, sells, revenue, platforms, other_platforms, price_seen, clicked_from, country, user_agent,
       vid, variant, utm_source, utm_medium, utm_campaign, utm_content, utm_term, referrer, device)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      name, email,
      clean(data.business_name, 160), clean(data.website, 300), clean(data.sells, 80), clean(data.revenue, 40),
      platforms, clean(data.other_platforms, 200), priceSeen, clean(data.clicked_from, 40),
      clean((request.cf && request.cf.country) || "", 8), clean(request.headers.get("user-agent"), 300),
      clean(vid || "", 32), tier,
      src.utm_source || "", src.utm_medium || "", src.utm_campaign || "", src.utm_content || "", src.utm_term || "", src.referrer || "",
      device(request.headers.get("user-agent") || "")
    )
    .run();
  if (capiAllowed(request, env, c)) {
    const leadId = /^[A-Za-z0-9._-]{6,64}$/.test(String(data.eid || "")) ? String(data.eid) : crypto.randomUUID();
    const page = request.headers.get("referer") || new URL(request.url).origin + "/start";
    ctx.waitUntil((async () => {
      const user_data = await capiUser(request, c, vid, email);
      const t = Math.floor(Date.now() / 1000);
      // Lead, plus Initiate checkout: choosing a priced plan and submitting details is the checkout, minus payment.
      await capiSend(env, [
        { event_name: "Lead", event_time: t, event_id: leadId, action_source: "website", event_source_url: page, user_data, custom_data: { content_name: "Early access" } },
        { event_name: "InitiateCheckout", event_time: t, event_id: leadId + ".ic", action_source: "website", event_source_url: page, user_data, custom_data: { content_name: "Early access" } },
      ]);
    })());
  }
  return json({ ok: true });
}

// ---- Owner-only access ---------------------------------------------------
// The stats pages only open for requests that come through Cloudflare Access
// (a login in front of /stats). The Worker checks Access's signed token itself,
// so the pages stay closed even if the Access rule is ever removed.
function b64url(str) {
  str = str.replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  return Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
}

async function ownerOnly(request, env) {
  const team = (env.ACCESS_TEAM || "").trim();
  const aud = (env.ACCESS_AUD || "").trim();
  const allowed = (env.ACCESS_EMAILS || "").toLowerCase().split(",").map((e) => e.trim()).filter(Boolean);
  if (!team || !aud || !allowed.length) return false;
  const token = request.headers.get("cf-access-jwt-assertion") || "";
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64url(parts[0])));
    const payload = JSON.parse(new TextDecoder().decode(b64url(parts[1])));
    const certs = await fetch(`https://${team}/cdn-cgi/access/certs`, { cf: { cacheTtl: 3600, cacheEverything: true } }).then((r) => r.json());
    const jwk = (certs.keys || []).find((k) => k.kid === header.kid);
    if (!jwk || header.alg !== "RS256") return false;
    const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
    if (!ok) return false;
    const now = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp < now) return false;
    if (payload.nbf && payload.nbf > now + 60) return false;
    if (payload.iss !== `https://${team}`) return false;
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(aud)) return false;
    if (!allowed.includes(String(payload.email || "").toLowerCase())) return false;
    return true;
  } catch {
    return false;
  }
}

// ---- Stats page ----------------------------------------------------------

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
}
function pct(a, b) {
  return b ? (100 * a / b).toFixed(1) + "%" : "-";
}
function table(head, rows) {
  if (!rows.length) return '<p class="empty">Nothing yet.</p>';
  return `<table><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr>${rows
    .map((r) => `<tr>${r.map((v) => `<td>${esc(v)}</td>`).join("")}</tr>`).join("")}</table>`;
}

async function stats(request, env) {
  const url = new URL(request.url);
  if (!(await ownerOnly(request, env))) return new Response("Not found", { status: 404 });
  const days = Math.min(Math.max(parseInt(url.searchParams.get("days") || "0", 10) || 0, 0), 3650);
  const since = days ? `datetime('now','-${days} days')` : "'1970-01-01'";

  const q = (sql) => env.DB.prepare(sql).all().then((r) => r.results);
  // Each person's first sign-up only: one per email and one per browser, so repeat submissions don't count twice.
  const FIRSTS = "(SELECT * FROM signups WHERE id IN (SELECT MIN(id) FROM signups GROUP BY lower(email))"
    + " AND id IN (SELECT MIN(id) FROM signups GROUP BY COALESCE(NULLIF(vid, ''), 'e:' || lower(email))))";
  const [filt] = await Promise.all([
    q(`SELECT COUNT(DISTINCT vid) everyone, COUNT(DISTINCT CASE WHEN vid IN (SELECT vid FROM events WHERE type = 'human') THEN vid END) people
       FROM events WHERE type IN ('view','get_started') AND created_at >= ${since}`),
  ]);
  // Time on site: seconds the page was open in front of the visitor, summed across pages and visits.
  const timeRows = await q(`SELECT vid, MAX(variant) variant, MAX(utm_content) ad, MAX(utm_term) adset, SUM(CAST(detail AS INTEGER)) ms FROM events
       WHERE type = 'time' AND vid IN (SELECT vid FROM events WHERE type = 'human') AND created_at >= ${since} GROUP BY vid`);
  const median = (arr) => {
    if (!arr.length) return null;
    const a = [...arr].sort((x, y) => x - y), m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  };
  const dur = (ms) => {
    if (ms == null) return "-";
    const sec = Math.round(ms / 1000);
    return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s`;
  };
  const medFor = (pred) => dur(median(timeRows.filter(pred).map((r) => r.ms)));
  const allMs = timeRows.map((r) => r.ms);
  const over = (sec) => pct(allMs.filter((m) => m >= sec * 1000).length, allMs.length);
  const timeSummary = allMs.length ? [[allMs.length, dur(median(allMs)), dur(allMs.reduce((a, b) => a + b, 0) / allMs.length), over(10), over(30), over(60), over(180)]] : [];
  const byCountry = await q(`SELECT COALESCE(NULLIF(country,''),'?') country, COUNT(DISTINCT vid) visitors FROM events
       WHERE type = 'human' AND created_at >= ${since} GROUP BY 1 ORDER BY visitors DESC LIMIT 20`);
  const [byTier, signTier, bySource, signSource, byDay, signDay, byFrom, recent, repeatTier, repeatClicks, signRepeat, byAd, signAd] = await Promise.all([
    q(`SELECT variant, COUNT(DISTINCT CASE WHEN type='view' THEN vid END) visitors, COUNT(DISTINCT CASE WHEN type='get_started' THEN vid END) clicked
       FROM events WHERE vid IN (SELECT vid FROM events WHERE type = \'human\') AND created_at >= ${since} GROUP BY variant`),
    q(`SELECT variant, COUNT(*) n FROM ${FIRSTS} WHERE created_at >= ${since} GROUP BY variant`),
    q(`SELECT COALESCE(NULLIF(utm_source,''), NULLIF(referrer,''), '(direct)') source, COALESCE(NULLIF(utm_campaign,''),'') campaign,
       COUNT(DISTINCT CASE WHEN type='view' THEN vid END) visitors, COUNT(DISTINCT CASE WHEN type='get_started' THEN vid END) clicked
       FROM events WHERE vid IN (SELECT vid FROM events WHERE type = \'human\') AND created_at >= ${since} GROUP BY 1, 2 ORDER BY visitors DESC LIMIT 30`),
    q(`SELECT COALESCE(NULLIF(utm_source,''), NULLIF(referrer,''), '(direct)') source, COALESCE(NULLIF(utm_campaign,''),'') campaign, COUNT(*) n
       FROM ${FIRSTS} WHERE created_at >= ${since} GROUP BY 1, 2`),
    q(`SELECT date(created_at) d, COUNT(DISTINCT CASE WHEN type='view' THEN vid END) visitors, COUNT(DISTINCT CASE WHEN type='get_started' THEN vid END) clicked
       FROM events WHERE vid IN (SELECT vid FROM events WHERE type = \'human\') AND created_at >= datetime('now','-14 days') GROUP BY d ORDER BY d DESC`),
    q(`SELECT date(created_at) d, COUNT(*) n FROM ${FIRSTS} WHERE created_at >= datetime('now','-14 days') GROUP BY d`),
    q(`SELECT detail button, COUNT(DISTINCT vid) clicked FROM events WHERE vid IN (SELECT vid FROM events WHERE type = \'human\') AND type='get_started' AND created_at >= ${since} GROUP BY detail ORDER BY clicked DESC`),
    q(`SELECT created_at, sells, revenue, platforms, price_seen, clicked_from,
       COALESCE(NULLIF(utm_source,''), NULLIF(referrer,''), '(direct)') source, utm_campaign, device
       FROM ${FIRSTS} WHERE created_at >= ${since} ORDER BY id DESC LIMIT 500`),
    q(`SELECT variant, COUNT(*) visitors, SUM(loads) loads, SUM(CASE WHEN days > 1 THEN 1 ELSE 0 END) returned
       FROM (SELECT vid, variant, COUNT(*) loads, COUNT(DISTINCT date(created_at)) days FROM events
             WHERE vid IN (SELECT vid FROM events WHERE type = \'human\') AND type='view' AND created_at >= ${since} GROUP BY vid, variant)
       GROUP BY variant`),
    q(`SELECT COUNT(*) clickers, SUM(n) clicks, SUM(CASE WHEN n > 1 THEN 1 ELSE 0 END) repeat_clickers
       FROM (SELECT vid, COUNT(*) n FROM events WHERE vid IN (SELECT vid FROM events WHERE type = \'human\') AND type='get_started' AND created_at >= ${since} GROUP BY vid)`),
    q(`SELECT (SELECT COUNT(*) FROM signups WHERE created_at >= ${since}) forms, (SELECT COUNT(*) FROM ${FIRSTS} WHERE created_at >= ${since}) people`),
    q(`SELECT utm_content ad, COALESCE(NULLIF(utm_term,''),'') adset, COUNT(DISTINCT CASE WHEN type='view' THEN vid END) visitors, COUNT(DISTINCT CASE WHEN type='get_started' THEN vid END) clicked
       FROM events WHERE vid IN (SELECT vid FROM events WHERE type = \'human\') AND utm_content <> '' AND created_at >= ${since} GROUP BY 1, 2 ORDER BY visitors DESC LIMIT 30`),
    q(`SELECT utm_content ad, COALESCE(NULLIF(utm_term,''),'') adset, COUNT(*) n FROM ${FIRSTS} WHERE utm_content <> '' AND created_at >= ${since} GROUP BY 1, 2`),
  ]);

  const tierPrice = (v) => (TIERS[v] ? TIERS[v].price : 0);
  const byPrice = (a, b) => tierPrice(a.variant) - tierPrice(b.variant);
  byTier.sort(byPrice); repeatTier.sort(byPrice);
  const sMap = Object.fromEntries(signTier.map((r) => [r.variant, r.n]));
  const tierRows = byTier.map((r) => {
    const s = sMap[r.variant] || 0;
    return [r.variant || "?", tierPrice(r.variant) ? formatPrice(tierPrice(r.variant)) : "", r.visitors, medFor((t) => t.variant === r.variant), r.clicked, pct(r.clicked, r.visitors), s, pct(s, r.clicked), pct(s, r.visitors)];
  });
  const srcMap = Object.fromEntries(signSource.map((r) => [r.source + "|" + r.campaign, r.n]));
  const sourceRows = bySource.map((r) => {
    const s = srcMap[r.source + "|" + r.campaign] || 0;
    return [r.source, r.campaign, r.visitors, r.clicked, s, pct(s, r.visitors)];
  });
  const adMap = Object.fromEntries(signAd.map((r) => [r.ad + "|" + r.adset, r.n]));
  const adRows = byAd.map((r) => {
    const s = adMap[r.ad + "|" + r.adset] || 0;
    return [r.ad, r.adset, r.visitors, medFor((t) => t.ad === r.ad && (t.adset || "") === r.adset), r.clicked, pct(r.clicked, r.visitors), s, pct(s, r.visitors)];
  });
  const UTM = "utm_source=meta&utm_medium=paid&utm_campaign={{campaign.name}}&utm_content={{ad.name}}&utm_term={{adset.name}}";
  const dMap = Object.fromEntries(signDay.map((r) => [r.d, r.n]));
  const dayRows = byDay.map((r) => [r.d, r.visitors, r.clicked, dMap[r.d] || 0]);
  const fromRows = byFrom.map((r) => [r.button || "(unknown)", r.clicked]);
  // Anonymous only: no names, emails, business names, websites or free-text answers on this page.
  const tally = (vals) => {
    const m = {};
    vals.forEach((v) => { if (v) m[v] = (m[v] || 0) + 1; });
    return Object.entries(m).sort((a, b) => b[1] - a[1]);
  };
  const total = recent.length;
  const share = (n) => pct(n, total);
  const sellsRows = tally(recent.map((r) => r.sells)).map(([k, n]) => [k, n, share(n)]);
  const revOrder = ["Not selling yet", "Under $1K", "$1K to $5K", "$5K to $20K", "$20K to $100K", "Over $100K"];
  const revRows = tally(recent.map((r) => r.revenue)).sort((a, b) => revOrder.indexOf(a[0]) - revOrder.indexOf(b[0])).map(([k, n]) => [k, n, share(n)]);
  const platRows = tally(recent.flatMap((r) => (r.platforms || "").split(",").map((x) => x.trim()))).map(([k, n]) => [k, n, share(n)]);
  const repeatRows = repeatTier.map((r) => [r.variant || "?", tierPrice(r.variant) ? formatPrice(tierPrice(r.variant)) : "", r.visitors, r.loads,
    r.visitors ? (r.loads / r.visitors).toFixed(1) : "-", r.returned, pct(r.returned, r.visitors)]);
  const rc = repeatClicks[0] || {};
  const sr = signRepeat[0] || {};
  const n = (x, one, many) => `${x || 0} ${(x || 0) === 1 ? one : many}`;
  const repeatNote = `${n(rc.clickers, "person", "people")} clicked Get started ${n(rc.clicks, "time", "times")} in total (${rc.repeat_clickers || 0} clicked more than once). `
    + `${n(sr.forms, "sign-up form was", "sign-up forms were")} submitted by ${n(sr.people, "unique person", "unique people")} (${n((sr.forms || 0) - (sr.people || 0), "repeat submission", "repeat submissions")}, not counted above).`;
  const recentRows = recent.slice(0, 50).map((r) => [r.created_at, r.sells, r.revenue, r.price_seen ? "$" + Number(r.price_seen).toLocaleString("en-US") : "", r.clicked_from, r.source, r.utm_campaign, r.device]);

  const rs = url.searchParams.get("reset");
  const resetMsg = rs === "all" ? "All visits, clicks and sign-ups were deleted. Counting starts again from zero."
    : rs === "visits" ? "All visits and clicks were deleted. Sign-ups were kept."
    : rs === "no" ? "Nothing was reset. Type RESET in the box to confirm." : "";
  const link = (d, label) => `<a href="/stats${d ? "?days=" + d : ""}"${d === days ? ' class="on"' : ""}>${label}</a>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<link rel="icon" href="/favicon.svg" type="image/svg+xml"><title>BizGauge test results</title><style>
body{margin:0;background:#F1F6F5;color:#12161C;font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:15px}
main{max-width:1200px;margin:0 auto;padding:28px 24px 60px}h1{font-size:26px;margin:0 0 6px}h2{font-size:18px;margin:34px 0 10px}
p.sub{color:#56606A;margin:0 0 16px}.ranges a{display:inline-block;margin-right:6px;padding:5px 12px;border:1px solid #C9D3D0;border-radius:99px;color:#12161C;text-decoration:none;background:#fff}
.ranges a.on{background:#12161C;color:#fff;border-color:#12161C}
table{border-collapse:collapse;width:100%;background:#fff;border:1px solid #DCE4E2;border-radius:10px;overflow:hidden;font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #EDF1F0;vertical-align:top}th{background:#F7FAF9;font-size:13px;color:#56606A;font-weight:600}
.wide{overflow-x:auto}.track{background:#fff;border:1px solid #DCE4E2;border-radius:10px;padding:16px 18px}.track p{margin:0 0 12px;color:#353D47;line-height:1.55}.track p.small{font-size:13px;color:#56606A;margin:12px 0 0}
.track .tr{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:8px}.track .lbl{width:120px;font-weight:600;font-size:13px;color:#56606A}
.track code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px;background:#F1F6F5;border:1px solid #DCE4E2;border-radius:6px;padding:7px 10px;word-break:break-all;flex:1;min-width:200px}
.track p code{display:inline;padding:1px 5px;min-width:0;font-size:12px}
.track button{font:inherit;font-size:13px;font-weight:600;padding:7px 14px;border-radius:8px;border:1px solid #12161C;background:#fff;cursor:pointer}.banner{background:#DCEFE4;border:1px solid #1F8A5B;color:#0F5C3A;padding:10px 14px;border-radius:10px;margin:10px 0 16px;font-weight:600}
.reset{background:#fff;border:1px solid #DCE4E2;border-radius:10px;padding:16px 18px}.reset p{margin:0 0 10px;color:#353D47}
.reset .chk{display:flex;gap:8px;align-items:center;margin-bottom:12px;color:#353D47}.reset .row{display:flex;gap:10px;flex-wrap:wrap}
.reset input[type=text]{font:inherit;padding:9px 12px;border:1px solid #C9D3D0;border-radius:8px;min-width:220px}
.reset button{font:inherit;font-weight:600;padding:9px 18px;border-radius:8px;border:1px solid #B42318;background:#B42318;color:#fff;cursor:pointer}.grid3{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px}.empty{color:#56606A}.note{color:#56606A;font-size:13px;line-height:1.6;margin-top:28px}a{color:#1F8A5B}
</style></head><body><main>
<h1>BizGauge test results</h1>
${resetMsg ? `<p class="banner">${esc(resetMsg)}</p>` : ""}
<p class="sub">Every number counts each person once, no matter how many times they reload or come back. Only real people are counted: a visitor counts once they scroll, tap, type or move the mouse with the page open for at least 2 seconds. Browsers marked as internal are left out. Updated live.</p>
<p class="sub">${esc(`${(filt[0] || {}).people || 0} real ${((filt[0] || {}).people || 0) === 1 ? "visitor" : "visitors"} counted. ${((filt[0] || {}).everyone || 0) - ((filt[0] || {}).people || 0)} more opened the page but never scrolled, tapped or moved the mouse (likely bots or site scanners), so they are left out.`)}</p>
<div class="ranges">${link(0, "All time")}${link(1, "Last 24 hours")}${link(7, "Last 7 days")}${link(30, "Last 30 days")}</div>
<h2>By price tier</h2>
${table(["Tier", "Price", "Visitors", "Median time on site", "Clicked Get started", "Click rate", "Signed up", "Of clickers", "Of visitors"], tierRows)}
<h2>Time on site</h2>
${table(["Visitors timed", "Median", "Average", "Stayed 10s+", "Stayed 30s+", "Stayed 1 min+", "Stayed 3 min+"], timeSummary)}
<p class="note" style="margin-top:10px">Time counts only while the page is on screen, adds up all pages and visits for each person, and pauses after 2 minutes with no scrolling, tapping or mouse movement. The median is the typical visitor; the average can be pulled up by a few long visits.</p>
<h2>Where visitors first came from</h2>
<p class="note" style="margin:0 0 10px">Each person is credited to how they first arrived, for 90 days. Someone who clicks an ad and later comes back by typing the address still counts for that ad. "(direct)" means they typed the address or used a bookmark. To test as a brand-new visitor, use a private or incognito window.</p>
${table(["First came from", "Campaign", "Visitors", "Clicked Get started", "Signed up", "Sign-up rate"], sourceRows)}
<h2>By ad (only visitors who arrived through an ad link)</h2>
${table(["Ad", "Ad set", "Visitors", "Median time on site", "Clicked Get started", "Click rate", "Signed up", "Sign-up rate"], adRows)}
<h2>Where real visitors are</h2>
${table(["Country", "Visitors"], byCountry.map((r) => [r.country, r.visitors]))}
<p class="note" style="margin-top:10px">Your Meta ads only run in the United States, so visitors from other countries did not come from the ads.</p>
<h2>Which Get started button</h2>
${table(["Button", "Visitors who clicked"], fromRows)}
<h2>Last 14 days</h2>
${table(["Date (UTC)", "Visitors that day", "Clicked Get started", "Signed up"], dayRows)}
<p class="note" style="margin-top:10px">Someone who visits on two different days is counted once on each day here, but only once in the totals above.</p>
<h2>Repeat visits</h2>
${table(["Tier", "Price", "Unique visitors", "Homepage loads", "Loads per visitor", "Came back another day", "Share who came back"], repeatRows)}
<p class="note" style="margin-top:10px">${esc(repeatNote)}</p>
<h2>Who is signing up</h2>
<div class="grid3">
<div>${table(["What they sell", "Sign-ups", "Share"], sellsRows)}</div>
<div>${table(["Monthly revenue", "Sign-ups", "Share"], revRows)}</div>
<div>${table(["Platforms used", "Sign-ups", "Share"], platRows)}</div>
</div>
<h2>Latest sign-ups (anonymous)</h2>
<div class="wide">${table(["Time (UTC)", "Sells", "Revenue", "Price seen", "Button", "Source", "Campaign", "Device"], recentRows)}</div>
<p class="note">Names, emails, business names, websites and written answers are not shown on this page. <a href="/stats.csv">Download the full sign-up list (CSV)</a> to see them.</p>
<h2>Ad tracking link</h2>
<div class="track">
<p>In Meta Ads Manager, at the <b>ad</b> level, scroll to <b>Tracking</b>. Use the website URL below, and paste the URL parameters into the <b>URL parameters</b> box. Meta fills in the campaign, ad set and ad names for every click, so the tables above can tell your ads apart.</p>
<div class="tr"><span class="lbl">Website URL</span><code id="tUrl">https://bizgauge.shop</code><button type="button" data-copy="tUrl">Copy</button></div>
<div class="tr"><span class="lbl">URL parameters</span><code id="tUtm">${esc(UTM)}</code><button type="button" data-copy="tUtm">Copy</button></div>
<p class="small">For other platforms, change <code>utm_source=meta</code> to the platform name (for example <code>utm_source=google</code> or <code>utm_source=reddit</code>) and type the campaign and ad names in place of the curly-bracket parts. Do not add <code>?internal=1</code> to ad links.</p>
</div>
<h2>Reset data</h2>
<form class="reset" method="post" action="/stats/reset">
<p>Deletes every visit and click so counting starts again from zero. Use this right before you start sending real traffic.</p>
<label class="chk"><input type="checkbox" name="signups" value="1"> Also delete all sign-ups (this cannot be undone)</label>
<div class="row"><input type="text" name="confirm" placeholder="Type RESET to confirm" autocomplete="off" spellcheck="false"><button type="submit">Reset data</button></div>
</form>
<p class="note" style="margin-top:10px">To stop counting your own visits, open the site once in each browser you use with ?internal=1 on the end of the address (for example bizgauge.shop/?internal=1).</p>
</main><script>document.querySelectorAll('[data-copy]').forEach(function(b){b.addEventListener('click',function(){var t=document.getElementById(b.dataset.copy).textContent;navigator.clipboard.writeText(t).then(function(){var o=b.textContent;b.textContent='Copied';setTimeout(function(){b.textContent=o;},1500);});});});</script></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", "x-robots-tag": "noindex" } });
}

async function statsReset(request, env) {
  const url = new URL(request.url);
  if (!(await ownerOnly(request, env))) return new Response("Not found", { status: 404 });
  if (request.method !== "POST") return Response.redirect(url.origin + "/stats", 303);
  // Only accept the form from this site itself.
  if (request.headers.get("origin") !== url.origin) return new Response("Forbidden", { status: 403 });
  const form = await request.formData();
  if (String(form.get("confirm") || "").trim().toUpperCase() !== "RESET") return Response.redirect(url.origin + "/stats?reset=no", 303);
  const withSignups = form.get("signups") === "1";
  const batch = [env.DB.prepare("DELETE FROM events"), env.DB.prepare("DELETE FROM sqlite_sequence WHERE name = 'events'")];
  if (withSignups) batch.push(env.DB.prepare("DELETE FROM signups"), env.DB.prepare("DELETE FROM sqlite_sequence WHERE name = 'signups'"));
  await env.DB.batch(batch);
  return Response.redirect(url.origin + "/stats?reset=" + (withSignups ? "all" : "visits"), 303);
}

async function statsCsv(request, env) {
  if (!(await ownerOnly(request, env))) return new Response("Not found", { status: 404 });
  const cols = ["created_at", "name", "email", "business_name", "website", "sells", "revenue", "platforms", "other_platforms", "price_seen", "variant", "clicked_from",
    "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "referrer", "country", "device"];
  const rows = (await env.DB.prepare(`SELECT ${cols.join(", ")} FROM signups ORDER BY id`).all()).results;
  const cell = (v) => {
    let s = String(v == null ? "" : v);
    if (/^[=+\-@]/.test(s)) s = "'" + s; // stop spreadsheet formulas
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const csv = [cols.join(",")].concat(rows.map((r) => cols.map((c) => cell(r[c])).join(","))).join("\n");
  return new Response(csv, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="bizgauge-signups.csv"', "cache-control": "no-store" },
  });
}

// ---- Router --------------------------------------------------------------

export default {
  async fetch(request, env, ctx) {
    const u = new URL(request.url);
    // One address only: send www.bizgauge.shop to bizgauge.shop, keeping the path and any ad tags,
    // so each visitor has one cookie, one price and is counted once.
    if (u.hostname.startsWith("www.")) {
      u.hostname = u.hostname.slice(4);
      return Response.redirect(u.toString(), 301);
    }
    const p = u.pathname;
    if (p === "/api/signup") return signup(request, env, ctx);
    if (p === "/api/human") return human(request, env);
    if (p === "/stats") return stats(request, env);
    if (p === "/stats.csv") return statsCsv(request, env);
    if (p === "/stats/reset") return statsReset(request, env);
    if (p === "/" || p === "/index.html" || p === "/start" || p === "/start.html" || p === "/start/") return servePage(request, env, ctx);
    const res = await env.ASSETS.fetch(request);
    return withFlags(res, request, cookies(request)[SKIP_COOKIE] === "1");
  },
};
