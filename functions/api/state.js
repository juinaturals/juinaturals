// Cloudflare Pages Function: /api/state
// Bind KV namespace JUINATURALS and add ADMIN_PIN as a secret in Pages settings.
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

export async function onRequest({ request, env }) {
  if (!env.JUINATURALS) return new Response("KV not bound", { status: 500 });

  if (request.method === "GET") {
    const state = (await env.JUINATURALS.get("state")) || "{}";
    return new Response(state, { headers: JSON_HEADERS });
  }

  if (request.method === "POST") {
    if (!env.ADMIN_PIN || request.headers.get("x-admin-pin") !== env.ADMIN_PIN) {
      return new Response("Unauthorized", { status: 401 });
    }

    if (new URL(request.url).searchParams.has("verify")) {
      return new Response("ok");
    }

    const contentLength = Number(request.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > 30_000) {
      return new Response("Too large", { status: 413 });
    }

    const body = await request.text();
    if (body.length > 30_000) return new Response("Too large", { status: 413 });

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
