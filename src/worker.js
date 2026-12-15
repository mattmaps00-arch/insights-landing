// Saves early access sign-ups from /start into the D1 database.
// Every other request is served from the static files.

const MAX = 300;

function clean(v, max = MAX) {
  if (typeof v !== "string") return "";
  return v.trim().slice(0, max);
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/signup") {
      if (request.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405);

      let data;
      try {
        data = await request.json();
      } catch {
        return json({ ok: false, error: "Invalid request" }, 400);
      }

      // hidden field that people never see; bots tend to fill it in
      if (clean(data.company_url)) return json({ ok: true });

      const name = clean(data.name, 120);
      const email = clean(data.email, 200).toLowerCase();
      if (!name) return json({ ok: false, error: "Please add your name." }, 400);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ ok: false, error: "Please check your email address." }, 400);

      const platforms = Array.isArray(data.platforms) ? data.platforms.map((p) => clean(p, 40)).filter(Boolean).join(", ") : "";

      await env.DB.prepare(
        `INSERT INTO signups (name, email, business_name, website, sells, revenue, platforms, other_platforms, price_seen, clicked_from, country, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          name,
          email,
          clean(data.business_name, 160),
          clean(data.website, 300),
          clean(data.sells, 80),
          clean(data.revenue, 40),
          platforms,
          clean(data.other_platforms, 200),
          clean(data.price_seen, 20),
          clean(data.clicked_from, 40),
          clean(request.cf && request.cf.country, 8),
          clean(request.headers.get("user-agent"), 300)
        )
        .run();

      return json({ ok: true });
    }

    return env.ASSETS.fetch(request);
  },
};
