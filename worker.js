import html from "./index.html";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/api/state") {
      if (!env.JUINATURALS) return new Response("KV not bound", { status: 500 });

      if (request.method === "GET") {
        const state = (await env.JUINATURALS.get("state")) || "{}";
        return new Response(state, { headers: JSON_HEADERS });
      }

      if (request.method === "POST") {
        if (!env.ADMIN_PIN || request.headers.get("x-admin-pin") !== env.ADMIN_PIN) {
          return new Response("Unauthorized", { status: 401 });
        }
        if (url.searchParams.has("verify")) return new Response("ok");
        const body = await request.text();
        if (body.length > 30000) return new Response("Too large", { status: 413 });
        try { JSON.parse(body); } catch { return new Response("Bad JSON", { status: 400 }); }
        await env.JUINATURALS.put("state", body);
        return new Response("ok");
      }

      return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
    }

    if (path === "/" || path === "/index.html") {
      return new Response(html, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "public, max-age=60",
        },
      });
    }

    return new Response("Not found", { status: 404 });
  },
};
