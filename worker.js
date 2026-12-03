import html from "./index.html";

const J = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const R = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: J });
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
const clean = (v, n) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, n);
const enc = new TextEncoder();

async function pbk(pin, salt) {
  const k = await crypto.subtle.importKey("raw", enc.encode(pin), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: 100000 }, k, 256));
}

const sec = (env) => env.SESSION_SECRET || env.ADMIN_PIN || "";

async function mkTok(env, ph) {
  const s = sec(env);
  if (!s) return undefined;
  const p = ph + "." + (Date.now() + 30 * 864e5);
  return p + "." + (await hmac(s, p));
}

async function who(rq, env) {
  const [ph, exp, sig] = (rq.headers.get("x-token") || "").split(".");
  const s = sec(env);
  if (!ph || !sig || !s || +exp < Date.now()) return null;
  return same(await hmac(s, ph + "." + exp), sig) ? ph : null;
}

const getAcct = async (env, ph) => JSON.parse((await env.JUINATURALS.get("acct:" + ph)) || "null");
const putAcct = (env, a) => env.JUINATURALS.put("acct:" + a.phone, JSON.stringify(a));

async function ensureAcct(env, o) {
  if (!o.newAcct) return;
  if (!(await getAcct(env, o.cust.phone))) {
    await putAcct(env, {
      phone: o.cust.phone,
      name: o.cust.name || "",
      email: o.cust.email || "",
      addrs: o.cust.addr ? [{ label: "Home", addr: o.cust.addr, pin: o.cust.pin || "" }] : [],
      ...o.newAcct,
      created: Date.now()
    });
  }
  o.newAcct = null;
}

async function markPaid(env, o, pid) {
  if (o.paid) return;
  o.paid = true;
  o.pid = pid;
  push(o, "Order placed", "Payment received");
  await ensureAcct(env, o);
  await putOrder(env, o);
}

const locked = async (env, ph) => +((await env.JUINATURALS.get("att:" + ph)) || 0) >= 5;
const failed = async (env, ph) => env.JUINATURALS.put("att:" + ph, String(+((await env.JUINATURALS.get("att:" + ph)) || 0) + 1), { expirationTtl: 900 });
const pub = (o) => ({ id: o.id, paid: o.paid, status: o.status, items: o.items, cart: o.cart, ship: o.ship, total: o.total, courier: o.courier, awb: o.awb, url: o.url, history: o.history, created: o.created });

async function sendOtp(env, phone, otp) {
  // Optional SMS webhook if configured; otherwise returns devOtp for seamless testing/preview
  if (env.OTP_WEBHOOK_URL) {
    try {
      await fetch(env.OTP_WEBHOOK_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ phone, otp, brand: "Jui Naturals" })
      });
      return { delivered: true };
    } catch (_e) {}
  }
  return { delivered: false, devOtp: otp };
}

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
        if (b.length > 50000) return R({ error: "Too large" }, 413);
        try { JSON.parse(b); } catch { return R({ error: "Bad JSON" }, 400); }
        await env.JUINATURALS.put("state", b);
        return R({ ok: 1 });
      }
      return R({ error: "Method not allowed" }, 405);
    }

    if (path === "/api/otp/request" && m === "POST") {
      const b = await rq.json().catch(() => ({}));
      const ph = clean(b.phone, 10).replace(/\D/g, "");
      if (!/^\d{10}$/.test(ph)) return R({ error: "Enter a valid 10-digit Indian mobile number" }, 400);
      if (await locked(env, ph)) return R({ error: "Too many tries. Please wait 15 minutes." }, 429);
      const otp = String(Math.floor(100000 + Math.random() * 900000));
      const salt = crypto.randomUUID();
      await env.JUINATURALS.put("otp:" + ph, JSON.stringify({ salt, hash: await pbk(otp, salt), exp: Date.now() + 300000 }), { expirationTtl: 300 });
      const sent = await sendOtp(env, ph, otp);
      const existing = await getAcct(env, ph);
      return R({ ok: 1, exists: !!existing, ...sent });
    }

    if (path === "/api/otp/verify" && m === "POST") {
      const b = await rq.json().catch(() => ({}));
      const ph = clean(b.phone, 10).replace(/\D/g, "");
      const code = clean(b.otp, 6).replace(/\D/g, "");
      if (!/^\d{10}$/.test(ph) || !/^\d{6}$/.test(code)) return R({ error: "Enter 10-digit mobile and 6-digit OTP" }, 400);
      if (await locked(env, ph)) return R({ error: "Too many tries. Please wait 15 minutes." }, 429);
      const rec = JSON.parse((await env.JUINATURALS.get("otp:" + ph)) || "null");
      if (!rec || Date.now() > rec.exp || (await pbk(code, rec.salt)) !== rec.hash) {
        await failed(env, ph);
        return R({ error: "Invalid or expired OTP" }, 401);
      }
      await env.JUINATURALS.delete("otp:" + ph);
      let acct = await getAcct(env, ph);
      const isNew = !acct;
      if (!acct) {
        const pin = /^\d{6}$/.test(clean(b.pin, 6)) ? clean(b.pin, 6) : String(Math.floor(100000 + Math.random() * 900000));
        const salt = crypto.randomUUID();
        acct = {
          phone: ph,
          name: clean(b.name, 60) || "",
          email: clean(b.email, 80) || "",
          addrs: [],
          salt,
          hash: await pbk(pin, salt),
          otpVerified: true,
          created: Date.now()
        };
        await putAcct(env, acct);
      }
      const token = await mkTok(env, ph);
      return R({
        ok: 1,
        isNew,
        token,
        profileComplete: !!(acct.name && acct.addrs && acct.addrs.length && acct.addrs[0].addr && /^\d{6}$/.test(acct.addrs[0].pin || "")),
        profile: { name: acct.name, email: acct.email, phone: acct.phone, addrs: acct.addrs || [] }
      });
    }

    if (path === "/api/order" && m === "POST") {
      const b = await rq.json().catch(() => null);
      if (!b || !Array.isArray(b.items) || !b.items.length || !b.cust) return R({ error: "Bad request" }, 400);
      const cu = {
        name: clean(b.cust.name, 60),
        phone: clean(b.cust.phone, 10).replace(/\D/g, ""),
        email: clean(b.cust.email, 80),
        addr: clean(b.cust.addr, 250),
        pin: clean(b.cust.pin, 6).replace(/\D/g, "")
      };
      if (cu.name.length < 2 || !/^\d{10}$/.test(cu.phone) || cu.addr.length < 8 || !/^\d{6}$/.test(cu.pin)) {
        return R({ error: "Please complete your name, 10-digit mobile, delivery address and 6-digit pincode" }, 400);
      }
      const st = JSON.parse((await env.JUINATURALS.get("state")) || "{}");
      let sub = 0;
      const lines = [], cart = [];
      for (const it of b.items.slice(0, 40)) {
        const s = st[it.k] || (DEF[it.k] ? { a: true, p: DEF[it.k] } : null);
        if (!s || !s.a) return R({ error: "An item in your cart is not available right now" }, 400);
        const z = [50, 100, 250].includes(+it.z) ? +it.z : 100;
        const q = Math.min(Math.max(parseInt(it.q) || 1, 1), 20);
        sub += pr(+s.p, z) * q;
        lines.push(`${clean(it.n || it.k, 60)} ${z} g Ã ${q}`);
        cart.push({ k: clean(it.k, 30), z, q });
      }
      const c = { ...SH, ...(st._ship || {}) };
      const ship = sub >= c.free ? 0 : c[zone(cu.pin)];
      const id = "JN" + Date.now().toString(36).toUpperCase().slice(-6) + Math.random().toString(36).slice(2, 4).toUpperCase();
      const o = { id, cust: cu, items: lines, cart, sub, ship, total: sub + ship, paid: false, status: "", history: [], created: Date.now() };
      push(o, "Awaiting payment");

      const ph = cu.phone;
      let acct = await getAcct(env, ph);
      const me = await who(rq, env);
      if (sec(env)) {
        if (!acct) {
          const pin = /^\d{6}$/.test(clean(b.pin, 20)) ? clean(b.pin, 20) : "000000";
          const salt = crypto.randomUUID();
          o.newAcct = { salt, hash: await pbk(pin, salt) };
          o.isNew = true;
        } else if (me === ph) {
          acct.name = cu.name || acct.name;
          acct.email = cu.email || acct.email;
          acct.addrs = acct.addrs || [];
          if (acct.addrs.length < 5 && !acct.addrs.some((x) => x.addr === cu.addr && x.pin === cu.pin)) {
            acct.addrs.unshift({ label: acct.addrs.length === 0 ? "Home" : "Saved Address", addr: cu.addr, pin: cu.pin });
          }
          await putAcct(env, acct);
        }
        const ix = JSON.parse((await env.JUINATURALS.get("u:" + ph)) || "[]");
        ix.push(id);
        await env.JUINATURALS.put("u:" + ph, JSON.stringify(ix.slice(-300)));
      }

      if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
        await ensureAcct(env, o);
        await putOrder(env, o);
        return R({ mode: "manual", id, token: await mkTok(env, ph) });
      }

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
      return R({ ok: 1, token: await mkTok(env, o.cust.phone) });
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

    if (path === "/api/login" && m === "POST") {
      const b = await rq.json().catch(() => ({})), ph = clean(b.phone, 10).replace(/\D/g, ""), a = await getAcct(env, ph);
      if (await locked(env, ph)) return R({ error: "Too many tries. Please wait 15 minutes." }, 429);
      if (!a || (await pbk(clean(b.pin, 20), a.salt)) !== a.hash) {
        await failed(env, ph);
        return R({ error: "Wrong mobile number or PIN" }, 401);
      }
      return R({ token: await mkTok(env, ph) });
    }

    if (path === "/api/reset" && m === "POST") {
      const b = await rq.json().catch(() => ({})), ph = clean(b.phone, 10).replace(/\D/g, ""), a = await getAcct(env, ph), o = await getOrder(env, clean(b.id, 20).toUpperCase());
      if (await locked(env, ph)) return R({ error: "Too many tries. Please wait 15 minutes." }, 429);
      if (!a || !o || o.cust.phone !== ph || !/^\d{6}$/.test(clean(b.pin, 20))) {
        await failed(env, ph);
        return R({ error: "Details do not match. Check your mobile, order ID and use a 6-digit PIN." }, 400);
      }
      a.salt = crypto.randomUUID();
      a.hash = await pbk(clean(b.pin, 20), a.salt);
      await putAcct(env, a);
      return R({ token: await mkTok(env, ph) });
    }

    if (path === "/api/me" && m === "GET") {
      const ph = await who(rq, env);
      if (!ph) return R({ error: "Please log in" }, 401);
      const a = await getAcct(env, ph);
      if (!a) return R({ error: "No account" }, 404);
      const ix = JSON.parse((await env.JUINATURALS.get("u:" + ph)) || "[]").slice(-200);
      const cut = Date.now() - 4 * 365 * 864e5;
      const os = (await Promise.all(ix.map((i) => getOrder(env, i)))).filter((o) => o && o.created > cut).sort((x, y) => y.created - x.created).map(pub);
      return R({ profile: { name: a.name || "", email: a.email || "", phone: a.phone, addrs: a.addrs || [] }, orders: os });
    }

    if (path === "/api/profile" && m === "POST") {
      const ph = await who(rq, env);
      if (!ph) return R({ error: "Please log in" }, 401);
      const a = await getAcct(env, ph), b = await rq.json().catch(() => ({}));
      if (!a) return R({ error: "No account" }, 404);
      const cleanName = clean(b.name, 60);
      const cleanEmail = clean(b.email, 80);
      const cleanAddrs = (Array.isArray(b.addrs) ? b.addrs : [])
        .slice(0, 5)
        .map((x, idx) => ({
          label: clean(x.label, 24) || (idx === 0 ? "Home" : "Address " + (idx + 1)),
          addr: clean(x.addr, 250),
          pin: clean(x.pin, 6).replace(/\D/g, "")
        }))
        .filter((x) => x.addr);
      if (cleanName) a.name = cleanName;
      a.email = cleanEmail;
      if (cleanAddrs.length) a.addrs = cleanAddrs;
      await putAcct(env, a);
      return R({ ok: 1, profile: { name: a.name || "", email: a.email || "", phone: a.phone, addrs: a.addrs || [] } });
    }

    if (path === "/api/track" && m === "GET") {
      const o = await getOrder(env, clean(url.searchParams.get("id"), 20).toUpperCase());
      if (!o || o.cust.phone !== clean(url.searchParams.get("phone"), 10).replace(/\D/g, "")) {
        return R({ error: "Order not found. Check the order ID and mobile number." }, 404);
      }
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
      o.courier = clean(b.courier, 40);
      o.awb = clean(b.awb, 40);
      o.url = /^https?:\/\//.test(b.url || "") ? clean(b.url, 300) : "";
      push(o, b.status, [o.courier, o.awb].filter(Boolean).join(" "));
      await putOrder(env, o);
      return R({ ok: 1 });
    }

    if (path === "/" || path === "/index.html") {
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" } });
    }
    return new Response("Not found", { status: 404 });
  },
};
