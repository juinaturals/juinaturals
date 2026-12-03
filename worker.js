import html from "./index.html";

const J = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const R = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: J });
// Defaults for the four starter products (used until you save in Admin)
const DEF = { moringa: 159, beetroot: 179, tomato: 179, onion: 139 };
const SH = { pune: 40, mh: 60, india: 90, free: 599 };
const STATUS = ["Awaiting payment", "Order placed", "Packing", "Dispatched", "Delivered", "Cancelled"];
const pr = (p, z) => (z == 50 ? Math.round((p * 0.55) / 5) * 5 : z == 250 ? Math.round((p * 2.2) / 10) * 10 : p);
const zone = (p) => (/^41[12]/.test(p) ? "pune" : /^4[0-4]/.test(p) ? "mh" : "india");
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg)));
}
const same = (a, b) => a.length === b.length && [...a].reduce((x, c, i) => x | (c.charCodeAt(0) ^ b.charCodeAt(i)), 0) === 0;
const isAdmin = (rq, env) => !!env.ADMIN_PIN && rq.headers.get("x-admin-pin") === env.ADMIN_PIN;
const getOrder = async (env, id) => JSON.parse((await env.JUINATURALS.get("order:" + id)) || "null");
const putOrder = (env, o) => env.JUINATURALS.put("order:" + o.id, JSON.stringify(o));
const push = (o, s, n) => { o.status = s; o.history.push({ s, t: Date.now(), n: n || "" }); };
async function markPaid(env, o, pid) {
  if (o.paid) return;
  o.paid = true; o.pid = pid;
  push(o, "Order placed", "Payment received");
  await putOrder(env, o);
}
const clean = (v, n) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, n);

const sec = (env) => env.SESSION_SECRET || "";
async function mkTok(env, ph) {
  const p = ph + "." + (Date.now() + 30 * 864e5);
  return p + "." + (await hmac(sec(env), p));
}
async function who(rq, env) {
  const [ph, exp, sig] = (rq.headers.get("x-token") || "").split(".");
  if (!ph || !sig || !sec(env) || +exp < Date.now()) return null;
  return same(await hmac(sec(env), ph + "." + exp), sig) ? ph : null;
}
const getAcct = async (env, ph) => JSON.parse((await env.JUINATURALS.get("acct:" + ph)) || "null");
const putAcct = (env, a) => env.JUINATURALS.put("acct:" + a.phone, JSON.stringify(a));
const pub = (o) => ({ id: o.id, paid: o.paid, status: o.status, items: o.items, cart: o.cart, ship: o.ship, total: o.total, courier: o.courier, awb: o.awb, url: o.url, history: o.history, created: o.created });
const DEFCP = [{ c: "WELCOME10", t: "p", v: 10, max: 100, min: 299, on: true }, { c: "SAVE50", t: "f", v: 50, min: 499, on: true }];
function quote(st, items, code) {
  let sub = 0; const lines = [], cart = [];
  for (const it of (Array.isArray(items) ? items : []).slice(0, 40)) {
    const s = st[it.k] || (DEF[it.k] ? { a: true, p: DEF[it.k] } : null);
    if (!s || !s.a) return { err: "An item in your cart is not available right now" };
    const z = [50, 100, 250].includes(+it.z) ? +it.z : 100, q = Math.min(Math.max(parseInt(it.q) || 1, 1), 20);
    sub += pr(+s.p, z) * q;
    lines.push(`${clean(it.n || it.k, 60)} ${z} g × ${q}`); cart.push({ k: clean(it.k, 30), z, q });
  }
  let disc = 0, msg = "", cc = "";
  if (code) {
    cc = clean(code, 20).toUpperCase();
    const c = (Array.isArray(st._cp) ? st._cp : DEFCP).find((x) => x.on && x.c === cc);
    if (!c) msg = "Invalid coupon code";
    else if (sub < (c.min || 0)) msg = `Add ₹${c.min - sub} more to use ${c.c}`;
    else disc = c.t === "p" ? Math.min(Math.floor((sub * c.v) / 100), c.max || 1e9) : Math.min(c.v, sub);
  }
  return { sub, disc, msg, cc, lines, cart };
}
const CANCELABLE = ["Awaiting payment", "Order placed"];

export default {
  async fetch(rq, env) {
    const url = new URL(rq.url), path = url.pathname, m = rq.method;
    if (!env.JUINATURALS && path.startsWith("/api/")) return R({ error: "KV not bound" }, 500);

    if (path === "/api/state") {
      if (m === "GET") return new Response((await env.JUINATURALS.get("state")) || "{}", { headers: J });
      if (m === "POST") {
        if (!isAdmin(rq, env)) return R({ error: "Unauthorized" }, 401);
        if (url.searchParams.has("verify")) return R({ ok: 1 });
        const b = await rq.text();
        if (b.length > 60000) return R({ error: "Too large" }, 413);
        try { JSON.parse(b); } catch { return R({ error: "Bad JSON" }, 400); }
        await env.JUINATURALS.put("state", b);
        return R({ ok: 1 });
      }
      return R({ error: "Method not allowed" }, 405);
    }

    if (path === "/api/quote" && m === "POST") {
      const b = await rq.json().catch(() => ({})), st = JSON.parse((await env.JUINATURALS.get("state")) || "{}"), q = quote(st, b.items, b.code);
      if (q.err) return R({ ok: false, msg: q.err });
      return R(q.disc ? { ok: true, disc: q.disc } : { ok: false, msg: q.msg || "Coupon not applicable" });
    }

    if (path === "/api/order" && m === "POST") {
      const ph = await who(rq, env);
      if (!ph) return R({ error: "Please log in to place an order" }, 401);
      const acct = await getAcct(env, ph), b = await rq.json().catch(() => null);
      if (!b || !Array.isArray(b.items) || !b.items.length) return R({ error: "Bad request" }, 400);
      const ad = acct && (acct.addrs || [])[+b.addr || 0];
      if (!acct || acct.name.length < 2 || !ad || !/^\d{6}$/.test(ad.pin) || ad.addr.length < 8) return R({ error: "Please complete your delivery details" }, 400);
      const cu = { name: acct.name, phone: ph, email: acct.email || "", addr: ad.addr, pin: ad.pin };
      const st = JSON.parse((await env.JUINATURALS.get("state")) || "{}");
      const q = quote(st, b.items, b.code);
      if (q.err) return R({ error: q.err }, 400);
      if (b.code && q.msg) return R({ error: q.msg }, 400);
      const { sub, lines, cart } = q, c = { ...SH, ...(st._ship || {}) };
      const net = sub - q.disc, ship = net >= c.free ? 0 : c[zone(cu.pin)];
      const id = "JN" + Date.now().toString(36).toUpperCase().slice(-6) + Math.random().toString(36).slice(2, 4).toUpperCase();
      const o = { id, cust: cu, items: lines, cart, sub, ship, disc: q.disc, code: q.cc, total: net + ship, paid: false, status: "", history: [], created: Date.now() };
      push(o, "Awaiting payment");
      const ix = JSON.parse((await env.JUINATURALS.get("u:" + ph)) || "[]"); ix.push(id);
      await env.JUINATURALS.put("u:" + ph, JSON.stringify(ix.slice(-300)));
      if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) { await putOrder(env, o); return R({ mode: "manual", id }); }
      const r = await fetch("https://api.razorpay.com/v1/orders", {
        method: "POST",
        headers: { authorization: "Basic " + btoa(env.RAZORPAY_KEY_ID + ":" + env.RAZORPAY_KEY_SECRET), "content-type": "application/json" },
        body: JSON.stringify({ amount: o.total * 100, currency: "INR", receipt: id }),
      });
      const rz = await r.json().catch(() => ({}));
      if (!r.ok || !rz.id) return R({ error: "Payment service is unavailable. Please try again or order on WhatsApp." }, 502);
      o.rzp = rz.id;
      await putOrder(env, o);
      await env.JUINATURALS.put("rz:" + rz.id, id);
      return R({ id, rzp: rz.id, key: env.RAZORPAY_KEY_ID, amount: o.total * 100 });
    }

    if (path === "/api/verify" && m === "POST") {
      const b = await rq.json().catch(() => null);
      const o = b && (await getOrder(env, clean(b.id, 20)));
      if (!o || !o.rzp || !env.RAZORPAY_KEY_SECRET) return R({ error: "Order not found" }, 404);
      const exp = await hmac(env.RAZORPAY_KEY_SECRET, o.rzp + "|" + clean(b.pid, 60));
      if (!same(exp, clean(b.sig, 100))) return R({ error: "Signature mismatch" }, 400);
      await markPaid(env, o, clean(b.pid, 60));
      return R({ ok: 1 });
    }

    if (path === "/api/webhook" && m === "POST") {
      const raw = await rq.text(), sig = rq.headers.get("x-razorpay-signature") || "";
      if (!env.RAZORPAY_WEBHOOK_SECRET || !same(await hmac(env.RAZORPAY_WEBHOOK_SECRET, raw), sig)) return R({ error: "bad signature" }, 400);
      const ev = JSON.parse(raw), pe = ev?.payload?.payment?.entity;
      if (pe && (ev.event === "payment.captured" || ev.event === "order.paid")) {
        const id = await env.JUINATURALS.get("rz:" + pe.order_id), o = id && (await getOrder(env, id));
        if (o) await markPaid(env, o, pe.id);
      }
      return R({ ok: 1 });
    }


    if (path === "/api/otp/send" && m === "POST") {
      if (!sec(env)) return R({ error: "Server not configured (SESSION_SECRET)" }, 500);
      const b = await rq.json().catch(() => ({})), ph = clean(b.phone, 10), K = env.JUINATURALS;
      if (!/^[6-9]\d{9}$/.test(ph)) return R({ error: "Enter a valid 10-digit mobile number" }, 400);
      const n = +((await K.get("osend:" + ph)) || 0);
      if (n >= 5) return R({ error: "Too many OTP requests. Please try again in an hour." }, 429);
      const otp = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
      if (env.MSG91_AUTHKEY && env.MSG91_TEMPLATE_ID) {
        const r = await fetch(`https://control.msg91.com/api/v5/otp?template_id=${env.MSG91_TEMPLATE_ID}&mobile=91${ph}&authkey=${env.MSG91_AUTHKEY}&otp=${otp}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || j.type !== "success") return R({ error: "Could not send SMS. Please try again." }, 502);
      } else if (env.OTP_DEV !== "1") return R({ error: "SMS service is not set up yet" }, 503);
      await K.put("osend:" + ph, String(n + 1), { expirationTtl: 3600 });
      await K.put("otp:" + ph, JSON.stringify({ h: await hmac(sec(env), ph + ":" + otp), n: 0 }), { expirationTtl: 300 });
      return R(env.MSG91_AUTHKEY ? { ok: 1 } : { ok: 1, devOtp: otp });
    }
    if (path === "/api/otp/verify" && m === "POST") {
      const b = await rq.json().catch(() => ({})), ph = clean(b.phone, 10), K = env.JUINATURALS;
      const rec = JSON.parse((await K.get("otp:" + ph)) || "null");
      if (!rec) return R({ error: "OTP expired. Please request a new one." }, 400);
      if (rec.n >= 5) { await K.delete("otp:" + ph); return R({ error: "Too many wrong tries. Request a new OTP." }, 429); }
      if (!same(rec.h, await hmac(sec(env), ph + ":" + clean(b.otp, 6)))) {
        rec.n++; await K.put("otp:" + ph, JSON.stringify(rec), { expirationTtl: 300 });
        return R({ error: "Wrong OTP. Please check and try again." }, 401);
      }
      await K.delete("otp:" + ph);
      if (!(await getAcct(env, ph))) await putAcct(env, { phone: ph, name: "", email: "", addrs: [], created: Date.now() });
      return R({ token: await mkTok(env, ph) });
    }
    if (path === "/api/me" && m === "GET") {
      const ph = await who(rq, env); if (!ph) return R({ error: "Please log in" }, 401);
      const a = await getAcct(env, ph); if (!a) return R({ error: "No account" }, 404);
      const ix = JSON.parse((await env.JUINATURALS.get("u:" + ph)) || "[]").slice(-200);
      const cut = Date.now() - 4 * 365 * 864e5;
      const os = (await Promise.all(ix.map((i) => getOrder(env, i)))).filter((o) => o && o.created > cut).sort((x, y) => y.created - x.created).map(pub);
      return R({ profile: { name: a.name, email: a.email, phone: a.phone, addrs: a.addrs || [] }, orders: os });
    }
    if (path === "/api/profile" && m === "POST") {
      const ph = await who(rq, env); if (!ph) return R({ error: "Please log in" }, 401);
      const a = await getAcct(env, ph), b = await rq.json().catch(() => ({}));
      if (!a) return R({ error: "No account" }, 404);
      a.name = clean(b.name, 60) || a.name; a.email = clean(b.email, 80);
      a.addrs = (Array.isArray(b.addrs) ? b.addrs : []).slice(0, 5).map((x) => ({ addr: clean(x.addr, 250), pin: clean(x.pin, 6) })).filter((x) => x.addr);
      await putAcct(env, a); return R({ ok: 1 });
    }
    if (path === "/api/cancel" && m === "POST") {
      const ph = await who(rq, env); if (!ph) return R({ error: "Please log in" }, 401);
      const b = await rq.json().catch(() => ({})), o = await getOrder(env, clean(b.id, 20));
      if (!o || o.cust.phone !== ph) return R({ error: "Order not found" }, 404);
      if (!CANCELABLE.includes(o.status)) return R({ error: "This order is already packed or shipped. Please WhatsApp us." }, 400);
      if (o.paid && o.pid) {
        const r = await fetch(`https://api.razorpay.com/v1/payments/${o.pid}/refund`, {
          method: "POST",
          headers: { authorization: "Basic " + btoa(env.RAZORPAY_KEY_ID + ":" + env.RAZORPAY_KEY_SECRET), "content-type": "application/json" },
          body: JSON.stringify({ amount: o.total * 100, notes: { order: o.id } }),
        });
        if (!r.ok) return R({ error: "Refund could not be started. Please WhatsApp us." }, 502);
      }
      push(o, "Cancelled", o.paid ? "Refund initiated by customer cancellation" : "Cancelled by customer");
      await putOrder(env, o);
      return R({ ok: 1 });
    }

    if (path === "/api/track" && m === "GET") {
      const o = await getOrder(env, clean(url.searchParams.get("id"), 20).toUpperCase());
      if (!o || o.cust.phone !== clean(url.searchParams.get("phone"), 10)) return R({ error: "Order not found. Check the order ID and mobile number." }, 404);
      return R({ id: o.id, paid: o.paid, status: o.status, items: o.items, ship: o.ship, total: o.total, courier: o.courier, awb: o.awb, url: o.url, history: o.history });
    }

    if (path === "/api/orders" && m === "GET") {
      if (!isAdmin(rq, env)) return R({ error: "Unauthorized" }, 401);
      const { keys } = await env.JUINATURALS.list({ prefix: "order:", limit: 100 });
      const all = (await Promise.all(keys.map((k) => env.JUINATURALS.get(k.name).then(JSON.parse)))).filter(Boolean);
      return R(all.sort((a, b) => b.created - a.created).map(({ newAcct, ...x }) => x));
    }

    if (path === "/api/status" && m === "POST") {
      if (!isAdmin(rq, env)) return R({ error: "Unauthorized" }, 401);
      const b = await rq.json().catch(() => null);
      const o = b && (await getOrder(env, clean(b.id, 20)));
      if (!o || !STATUS.includes(b.status)) return R({ error: "Bad request" }, 400);
      o.courier = clean(b.courier, 40); o.awb = clean(b.awb, 40); o.url = /^https?:\/\//.test(b.url || "") ? clean(b.url, 300) : "";
      push(o, b.status, [o.courier, o.awb].filter(Boolean).join(" "));
      await putOrder(env, o);
      return R({ ok: 1 });
    }

    if (path === "/" || path === "/index.html")
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" } });
    return new Response("Not found", { status: 404 });
  },
};
