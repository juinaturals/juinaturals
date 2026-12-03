// Cloudflare Pages Function: /api/state
// Setup: Pages project -> Settings -> Bindings: add KV namespace binding named JUINATURALS
//        Settings -> Variables and Secrets: add secret ADMIN_PIN (your own PIN)
const J = { "content-type": "application/json", "cache-control": "no-store" };

export async function onRequest({ request, env }) {
  if (!env.JUINATURALS) return new Response("KV not bound", { status: 500 });
  if (request.method === "GET") {
    return new Response((await env.JUINATURALS.get("state")) || "{}", { headers: J });
  }
  if (request.method === "POST") {
    if (!env.ADMIN_PIN || request.headers.get("x-admin-pin") !== env.ADMIN_PIN)
      return new Response("Unauthorized", { status: 401 });
    if (new URL(request.url).searchParams.get("verify")) return new Response("ok");
    const body = await request.text();
    if (body.length > 30000) return new Response("Too large", { status: 413 });
    try { JSON.parse(body); } catch { return new Response("Bad JSON", { status: 400 }); }
    await env.JUINATURALS.put("state", body);
    return new Response("ok");
  }
  return new Response("Method not allowed", { status: 405 });
}
