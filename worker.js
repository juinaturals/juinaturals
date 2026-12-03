const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/state") {
      if (!env.JUINATURALS) {
        return new Response("KV not bound", { status: 500 });
      }

      if (request.method === "GET") {
        const state = (await env.JUINATURALS.get("state")) || "{}";
        return new Response(state, { headers: JSON_HEADERS });
      }

      if (request.method === "POST") {
        if (!env.ADMIN_PIN || request.headers.get("x-admin-pin") !== env.ADMIN_PIN) {
          return new Response("Unauthorized", { status: 401 });
        }

        if (url.searchParams.has("verify")) {
          return new Response("ok");
        }

        const body = await request.text();
        if (body.length > 30000) {
          return new Response("Too large", { status: 413 });
        }

        try {
          JSON.parse(body);
        } catch {
          return new Response("Bad JSON", { status: 400 });
        }

        await env.JUINATURALS.put("state", body);
        return new Response("ok");
      }

      return new Response("Method not allowed", {
        status: 405,
        headers: { allow: "GET, POST" },
      });
    }

    // Keep source files from the previous Pages layout from being served as assets.
    if (
      url.pathname.startsWith("/functions/") ||
      url.pathname === "/worker.js" ||
      url.pathname === "/wrangler.jsonc"
    ) {
      return new Response("Not found", { status: 404 });
    }

    // The storefront is a root-level index.html. Map / explicitly so it continues
    // to load even when the Worker is configured to run before static assets.
    if (url.pathname === "/") {
      const indexUrl = new URL("/index.html", url);
      return env.ASSETS.fetch(new Request(indexUrl, request));
    }

    return env.ASSETS.fetch(request);
  },
};
