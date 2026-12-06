import html from "./index.html";

const J = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };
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
const isAdmin = (rq, env) => !!env.ADMIN_PIN && same(rq.headers.get("x-admin-pin") || "", env.ADMIN_PIN);
// Returns a Response to send back when the caller is not the owner, or null when the PIN is right.
async function adminDeny(rq, env) {
  if (!env.ADMIN_PIN) return R({ error: "ADMIN_PIN is not set in Cloudflare" }, 401);
  const ip = rq.headers.get("cf-connecting-ip") || "x", k = "admfail:" + ip;
  const n = +((await env.JUINATURALS.get(k)) || 0);
  if (n >= 8) return R({ error: "Too many wrong PIN attempts. Please try again in 15 minutes." }, 429);
  if (isAdmin(rq, env)) return null;
  await env.JUINATURALS.put(k, String(n + 1), { expirationTtl: 900 });
  return R({ error: "Unauthorized" }, 401);
}
const getOrder = async (env, id) => JSON.parse((await env.JUINATURALS.get("order:" + id)) || "null");
const putOrder = (env, o) => env.JUINATURALS.put("order:" + o.id, JSON.stringify(o));
// Newest-first list of order ids so the admin always sees the latest orders (KV keys are not sorted by time).
async function ordIdx(env, id) {
  const ix = JSON.parse((await env.JUINATURALS.get("oidx")) || "[]");
  ix.push(id);
  await env.JUINATURALS.put("oidx", JSON.stringify(ix.slice(-1500)));
}
const push = (o, s, n) => { o.status = s; o.history.push({ s, t: Date.now(), n: n || "" }); };

async function markPaid(env, o, pid) {
  if (o.paid) return;
  o.paid = true; o.pid = pid;
  let note = "Payment received";
  if (o.held && o.released) { // the stock hold expired before payment arrived: take the stock again
    const h = await takeStock(env, o.cart, true);
    o.released = false; o.expired = false;
    if (h.short.length) note += " (paid after the stock hold expired; stock is now short for " + h.short.join(", ") + ")";
  }
  push(o, "Order placed", note);
  await putOrder(env, o);
}

// Server-to-server check that a Razorpay payment really belongs to this order and is paid in full.
async function rzConfirm(env, o, pid) {
  try {
    const r = await fetch("https://api.razorpay.com/v1/payments/" + encodeURIComponent(pid), { headers: { authorization: rzAuth(env) } });
    const p = await r.json().catch(() => ({}));
    return r.ok && p.order_id === o.rzp && p.status === "captured" && p.amount === toPaise(o.total);
  } catch (e) { return false; }
}

// Razorpay needs a whole number of paise. Never send a fractional or zero amount.
const toPaise = (n) => Math.round(Number(n) * 100);
const rzAuth = (env) => "Basic " + btoa(env.RAZORPAY_KEY_ID + ":" + env.RAZORPAY_KEY_SECRET);

const clean = (v, n) => String(v ?? "").replace(/[<>]/g, "").trim().slice(0, n);
const enc = new TextEncoder();

// ===== Stock tracking =====
// KV "stock" = { productKey: packsInStock }. A product with no entry is not tracked (unlimited).
// Stock is reserved when an order is created and given back when the order is cancelled, or when an
// unpaid online-payment order is not paid within HOLD_MS.
const KEYRE = /^[a-z][a-z0-9]{1,24}$/;
const HOLD_MS = 30 * 60 * 1000;
const kvJ = async (env, k, d) => JSON.parse((await env.JUINATURALS.get(k)) || "null") ?? d;
const needOf = (cart) => { const n = {}; for (const c of cart || []) n[c.k] = (n[c.k] || 0) + c.q; return n; };

const needZ = (cart) => { const n = {}; for (const c of cart || []) { const o = (n[c.k] ||= {}); o[c.z] = (o[c.z] || 0) + c.q; } return n; };
const szRows = (s) => (s && Array.isArray(s.sz) ? s.sz.filter((r) => r && r.z > 0) : []);

// force=true takes whatever is possible (never below 0) and reports the short products instead of failing.
// Two stock levels: "stock" (packs per product, all sizes) and "szstock" (packs per product and size).
async function takeStock(env, cart, force) {
  const stk = await kvJ(env, "stock", {}), szs = await kvJ(env, "szstock", {}), nd = needOf(cart), nz = needZ(cart), short = [];
  const trk = Object.keys(nd).some((k) => stk[k] !== undefined) || Object.keys(nz).some((k) => Object.keys(nz[k]).some((z) => szs[k] && szs[k][z] !== undefined));
  if (!trk) return { ok: true, short };
  let msg = "";
  for (const k in nd) if (stk[k] !== undefined && nd[k] > stk[k]) { short.push(k); msg ||= stk[k] <= 0 ? "Sorry, " + k + " just went out of stock. Please remove it from your cart." : "Only " + stk[k] + " left of " + k + ". Please reduce the quantity."; }
  for (const k in nz) for (const z in nz[k]) { const l = szs[k] && szs[k][z]; if (l !== undefined && nz[k][z] > l) { short.push(k + " " + z + "g"); msg ||= l <= 0 ? "Sorry, " + k + " " + z + " g just went out of stock. Please remove it from your cart." : "Only " + l + " left of " + k + " " + z + " g. Please reduce the quantity."; } }
  if (short.length && !force) return { err: msg };
  for (const k in nd) if (stk[k] !== undefined) stk[k] = Math.max(0, stk[k] - nd[k]);
  for (const k in nz) for (const z in nz[k]) if (szs[k] && szs[k][z] !== undefined) szs[k][z] = Math.max(0, szs[k][z] - nz[k][z]);
  await env.JUINATURALS.put("stock", JSON.stringify(stk));
  await env.JUINATURALS.put("szstock", JSON.stringify(szs));
  return { ok: true, short };
}

// Gives the reserved packs back. Safe to call twice; only orders that actually reserved stock are touched.
async function releaseStock(env, o) {
  if (!o.held || o.released) return;
  if (o.wal && !o.walBack) { const wa = await getAcct(env, o.cust.phone); if (wa) { wa.wallet = (wa.wallet || 0) + o.wal; await putAcct(env, wa); } o.walBack = true; }
  const stk = await kvJ(env, "stock", {}), szs = await kvJ(env, "szstock", {}), nd = needOf(o.cart), nz = needZ(o.cart);
  for (const k in nd) if (stk[k] !== undefined) stk[k] += nd[k];
  for (const k in nz) for (const z in nz[k]) if (szs[k] && szs[k][z] !== undefined) szs[k][z] += nz[k][z];
  await env.JUINATURALS.put("stock", JSON.stringify(stk));
  await env.JUINATURALS.put("szstock", JSON.stringify(szs));
  o.released = true;
}

async function addHold(env, id, ttl) {
  const h = await kvJ(env, "holds", []);
  h.push({ id, t: Date.now(), ttl: ttl || HOLD_MS });
  await env.JUINATURALS.put("holds", JSON.stringify(h.slice(-300)));
}

// Cancels online-payment orders that were never paid and frees their stock.
async function sweepHolds(env) {
  const h = await kvJ(env, "holds", []);
  if (!h.length) return;
  const now = Date.now(), life = (x) => x.ttl || HOLD_MS;
  if (!h.some((x) => now - x.t >= life(x))) return;
  const keep = [];
  for (const x of h) {
    if (now - x.t < life(x)) { keep.push(x); continue; }
    const o = await getOrder(env, x.id);
    if (!o || o.paid || o.utr || o.status === "Cancelled") continue; // paid, or customer reported a payment: owner decides
    push(o, "Cancelled", "Payment not completed in time. Stock released.");
    o.expired = true;
    await releaseStock(env, o);
    await putOrder(env, o);
  }
  await env.JUINATURALS.put("holds", JSON.stringify(keep));
}

// ===== Demand tracking =====
// KV "dem" = { d: { "YYYY-MM-DD": { key: {s,a,c,o} } }, live: { sid: {t, i:[[key,size,qty]]} }, miss: { term: count }, since }
// s = searches, a = cart adds, c = checkout starts, o = packs ordered. Kept for 30 days.
const istDay = (t = Date.now()) => new Date(t + 19800000).toISOString().slice(0, 10);
async function demLoad(env) { const d = (await kvJ(env, "dem", null)) || {}; d.d ||= {}; d.live ||= {}; d.miss ||= {}; return d; }
function demBump(dem, k, f, n = 1) { const day = (dem.d[istDay()] ||= {}); const r = (day[k] ||= { s: 0, a: 0, c: 0, o: 0 }); r[f] += n; }
async function demSave(env, dem) {
  const cut = istDay(Date.now() - 29 * 864e5), now = Date.now();
  for (const d of Object.keys(dem.d)) if (d < cut) delete dem.d[d];
  for (const s of Object.keys(dem.live)) if (now - dem.live[s].t > 7 * 864e5) delete dem.live[s];
  const ls = Object.entries(dem.live);
  if (ls.length > 400) ls.sort((a, b) => b[1].t - a[1].t).slice(400).forEach(([s]) => delete dem.live[s]);
  const ms = Object.entries(dem.miss);
  if (ms.length > 150) ms.sort((a, b) => b[1] - a[1]).slice(100).forEach(([w]) => delete dem.miss[w]);
  dem.since ||= istDay();
  await env.JUINATURALS.put("dem", JSON.stringify(dem));
}
async function demOrder(env, cart) {
  try { const dm = await demLoad(env); for (const c of cart) demBump(dm, c.k, "o", c.q); await demSave(env, dm); } catch (e) {}
}

async function pbk(pin, salt) {
  const k = await crypto.subtle.importKey("raw", enc.encode(pin), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: 100000 }, k, 256));
}

const goodPin = (p) => /^\d{6}$/.test(p) && !/^(\d)\1{5}$/.test(p) && !"01234567890".includes(p) && !"09876543210".includes(p);
const locked = async (env, ph) => +((await env.JUINATURALS.get("att:" + ph)) || 0) >= 5;
const failed = async (env, ph) => env.JUINATURALS.put("att:" + ph, String(+((await env.JUINATURALS.get("att:" + ph)) || 0) + 1), { expirationTtl: 900 });
// Signing secret. Uses SESSION_SECRET if you set it; otherwise a random one is created once and kept in KV.
// (The old built-in default was public, so anyone could have forged a login token.)
let _secCache = "";
const sec = async (env) => {
  if (env.SESSION_SECRET) return env.SESSION_SECRET;
  if (_secCache) return _secCache;
  let v = await env.JUINATURALS.get("sys:secret");
  if (!v) { v = hex(crypto.getRandomValues(new Uint8Array(32))); await env.JUINATURALS.put("sys:secret", v); }
  return (_secCache = v);
};

async function mkTok(env, ph) {
  const p = ph + "." + (Date.now() + 30 * 864e5);
  return p + "." + (await hmac(await sec(env), p));
}

async function who(rq, env) {
  const [ph, exp, sig] = (rq.headers.get("x-token") || "").split(".");
  if (!ph || !sig || +exp < Date.now()) return null;
  return same(await hmac(await sec(env), ph + "." + exp), sig) ? ph : null;
}

const getAcct = async (env, ph) => JSON.parse((await env.JUINATURALS.get("acct:" + ph)) || "null");
const putAcct = (env, a) => env.JUINATURALS.put("acct:" + a.phone, JSON.stringify(a));
const pub = (o) => ({ id: o.id, paid: o.paid, status: o.status, items: o.items, cart: o.cart, ship: o.ship, total: o.total, courier: o.courier, awb: o.awb, url: o.url, history: o.history, created: o.created, mode: o.rzp ? "rzp" : "manual", utr: o.utr || "", pid: o.paid ? o.pid || "" : "", to: o.cust ? o.cust.addr + ", " + o.cust.pin : "" });
const DEFCP = [{ c: "WELCOME10", t: "p", v: 10, max: 100, min: 299, on: true }, { c: "SAVE50", t: "f", v: 50, min: 499, on: true }];

function quote(st, items, code, extra, stk, szs) {
  let sub = 0; const lines = [], cart = [];
  for (const it of (Array.isArray(items) ? items : []).slice(0, 40)) {
    const s = st[it.k] || (DEF[it.k] ? { a: true, p: DEF[it.k] } : null);
    if (!s || !s.a || s.hide) return { err: "An item in your cart is not available right now" };
    const rows = szRows(s), zr = Math.floor(+it.z), q = Math.min(Math.max(parseInt(it.q) || 1, 1), 20);
    let z, unit;
    if (rows.length) {
      const r = rows.find((x) => x.z === zr && x.a !== false);
      if (!r) return { err: "A pack size in your cart is no longer available. Please remove it and add it again." };
      z = zr; unit = Math.round(+r.p > 0 ? +r.p : pr(+s.p, z));
    } else { z = [50, 100, 250].includes(zr) ? zr : 100; unit = Math.round(pr(+s.p, z)); }
    sub += unit * q;
    lines.push(`${clean(it.n || it.k, 60)} ${z} g \u00d7 ${q}`);
    cart.push({ k: clean(it.k, 30), z, q });
  }
  if (stk) { // stock check (used when an order is placed)
    const nd = needOf(cart), list = Array.isArray(items) ? items : [];
    for (const k in nd) {
      if (stk[k] === undefined || nd[k] <= stk[k]) continue;
      const nm = clean((list.find((x) => x && x.k === k) || {}).n || k, 60);
      return { err: stk[k] <= 0 ? nm + " is out of stock. Please remove it from your cart." : "Only " + stk[k] + " left of " + nm + ". Please reduce the quantity." };
    }
  }
  if (szs) {
    const nz = needZ(cart), list = Array.isArray(items) ? items : [];
    for (const k in nz) for (const z in nz[k]) {
      const l = szs[k] && szs[k][z];
      if (l === undefined || nz[k][z] <= l) continue;
      const nm = clean((list.find((x) => x && x.k === k) || {}).n || k, 60);
      return { err: l <= 0 ? nm + " (" + z + " g) is out of stock. Please remove it from your cart." : "Only " + l + " left of " + nm + " (" + z + " g). Please reduce the quantity." };
    }
  }
  let disc = 0, msg = "", cc = "", bulk = 0;
  { // "Buy N packs, save P%" automatic discount (set in Admin > Offers)
    const T = st._tier || {}, nq = cart.reduce((a, x) => a + x.q, 0);
    if (+T.q > 0 && +T.p > 0 && nq >= +T.q) bulk = Math.floor((sub * Math.min(+T.p, 50)) / 100);
  }
  if (code) {
    cc = clean(code, 20).toUpperCase();
    const c = extra && extra.c === cc ? extra : (Array.isArray(st._cp) ? st._cp : DEFCP).find((x) => x.on && x.c === cc);
    if (!c) msg = "Invalid coupon code";
    else if (sub < (c.min || 0)) msg = `Add \u20b9${c.min - sub} more to use ${c.c}`;
    else disc = c.t === "p" ? Math.min(Math.floor((sub * c.v) / 100), c.max || 1e9) : Math.min(c.v, sub);
  }
  if (disc + bulk > sub) disc = Math.max(0, sub - bulk);
  return { sub, disc, bulk, msg, cc, lines, cart };
}

const otp6 = () => String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const mask = (e) => e.replace(/^(.).*?(@.*)$/, "$1***$2");

async function sendMail(env, to, otp) {
  if (env.RESEND_API_KEY && env.MAIL_FROM) {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: "Bearer " + env.RESEND_API_KEY, "content-type": "application/json" },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: [to],
        subject: `Your Jui Naturals OTP: ${otp}`,
        text: `Your Jui Naturals verification OTP is ${otp}. Valid for 10 minutes.`,
        html: `<div style="font-family:Arial,sans-serif;padding:16px"><h2 style="color:#24543c">Jui Naturals \u00b7 Family Care Pantry</h2><p>Your 6-digit verification OTP is:</p><p style="font-size:30px;font-weight:bold;letter-spacing:6px;color:#143222">${otp}</p><p>Valid for 10 minutes. If you did not request this, please ignore this email.</p></div>`
      }),
    });
    return r.ok ? { ok: true } : { err: "Could not send email OTP. Please try again." };
  }
  return env.OTP_DEV === "1" ? { ok: true, dev: true } : { err: "Email service (RESEND_API_KEY / MAIL_FROM) is not configured yet." };
}

/**
 * Sends OTP via WhatsApp Cloud API (Meta) or custom WHATSAPP_WEBHOOK_URL.
 * Returns:
 * - { ok: true, dev?: boolean } if delivered via WhatsApp
 * - { notRegistered: true } if WhatsApp API reports number is not on WhatsApp (error codes 131026 / 131030 / 1006 / 404)
 * - { err: string } on hard gateway error
 */
async function sendWhatsAppOtp(env, phone, otp) {
  // Option A: Official Meta WhatsApp Cloud API
  if (env.WA_TOKEN && env.WA_PHONE_ID) {
    const tpl = env.WA_OTP_TEMPLATE || "jui_otp";
    const lang = env.WA_TEMPLATE_LANG || "en_US";
    const r = await fetch(`https://graph.facebook.com/v20.0/${env.WA_PHONE_ID}/messages`, {
      method: "POST",
      headers: { authorization: "Bearer " + env.WA_TOKEN, "content-type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: "91" + phone,
        type: "template",
        template: {
          name: tpl,
          language: { code: lang },
          components: [
            { type: "body", parameters: [{ type: "text", text: otp }] },
            { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: otp }] }
          ]
        }
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.messages?.[0]?.id) return { ok: true };
    const code = j?.error?.code;
    console.log("WA error", JSON.stringify(j?.error || j));
    // 131026 = message undeliverable (number not on WhatsApp). Everything else is a config problem.
    if (code === 131026) return { notRegistered: true };
    return { err: "WhatsApp error " + (code || "") + ": " + (j?.error?.message || "gateway error") };
  }

  // Option B: Custom WhatsApp Provider Webhook (Interakt, AiSensy, Gupshup, Twilio, WATI)
  if (env.WHATSAPP_WEBHOOK_URL) {
    const r = await fetch(env.WHATSAPP_WEBHOOK_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(env.WHATSAPP_WEBHOOK_KEY ? { authorization: "Bearer " + env.WHATSAPP_WEBHOOK_KEY } : {})
      },
      body: JSON.stringify({ phone: "91" + phone, otp, brand: "Jui Naturals" })
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 404 || j.notRegistered === true || j.whatsapp === false) return { notRegistered: true };
    if (r.ok) return { ok: true };
    return { err: j.error || "WhatsApp provider error" };
  }

  // Option C: Dev / Preview mode (OTP_DEV=1)
  if (env.OTP_DEV === "1") {
    // Allow testing unregistered WhatsApp numbers in dev mode if number ends with 000
    if (phone.endsWith("000")) return { notRegistered: true };
    return { ok: true, dev: true };
  }

  return { notConfigured: true };
}

async function throttle(env, rq, ph) {
  const K = env.JUINATURALS, ip = rq.headers.get("cf-connecting-ip") || "x", day = new Date().toISOString().slice(0, 10);
  const keys = ["osend:" + ph, "oip:" + ip, "oday:" + day], lim = [8, 15, 200], ttl = [3600, 3600, 86400];
  const n = await Promise.all(keys.map((k) => K.get(k)));
  for (let i = 0; i < 3; i++) if (+n[i] >= lim[i]) return i === 2 ? "High traffic right now. Please try again later." : "Too many OTP requests. Please try again in an hour.";
  await Promise.all(keys.map((k, i) => K.put(k, String(+n[i] + 1), { expirationTtl: ttl[i] })));
  return "";
}

// ===== Refer & Earn =====
// Referrer gets a single-use reward coupon once their friend's FIRST order is marked Delivered.
// Change the reward here, or add "_ref": {"t":"p","v":10,"min":299,"max":100} to the saved state.
const REF_REWARD = { t: "f", v: 50, min: 299, max: 0 }; // t: "f" = flat \u20b9 off, "p" = % off
const rwdCfg = (st) => ({ ...REF_REWARD, ...((st && st._ref) || {}) });
const maskPh = (p) => String(p).slice(0, 2) + "\u2022\u2022\u2022\u2022" + String(p).slice(-2);
const normAddr = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const REAL = ["Order placed", "Packing", "Dispatched", "Delivered"];

async function refCodeFor(env, ph) {
  const a = await getAcct(env, ph);
  if (!a) return "";
  if (a.refCode) return a.refCode;
  const code = "J" + (await hmac(await sec(env), "ref:" + ph)).slice(0, 7).toUpperCase();
  await env.JUINATURALS.put("refcode:" + code, ph);
  a.refCode = code;
  await putAcct(env, a);
  return code;
}

// Is this order eligible to carry a referral? Returns the referrer's phone, or "".
async function refAttach(env, acct, ph, ad, rawRef) {
  const code = clean(rawRef, 12).toUpperCase();
  if (!/^J[A-F0-9]{7}$/.test(code)) return "";
  const by = await env.JUINATURALS.get("refcode:" + code);
  if (!by || by === ph) return "";
  const ra = await getAcct(env, by);
  if (!ra) return "";
  const mine = normAddr(ad.addr);
  if ((ra.addrs || []).some((x) => normAddr(x.addr) === mine)) return ""; // same address as the referrer
  const ix = JSON.parse((await env.JUINATURALS.get("u:" + ph)) || "[]");
  const prior = await Promise.all(ix.map((i) => getOrder(env, i)));
  if (prior.some((o) => o && REAL.includes(o.status))) return ""; // not a first purchase
  if (acct.refOrder) {
    const po = await getOrder(env, acct.refOrder);
    if (po && po.status !== "Cancelled") return ""; // this friend already has a live referred order
  }
  return by;
}

async function rwdRec(env, code) {
  return JSON.parse((await env.JUINATURALS.get("rc:" + code)) || "null");
}
async function rwdUsed(env, rec) {
  if (!rec.used) return false;
  const uo = await getOrder(env, rec.used);
  return !!(uo && uo.status !== "Cancelled"); // reward comes back if the order using it was cancelled
}

// Validate a referral reward code typed at checkout. null = not a reward code.
async function rwdFor(env, code, ph) {
  const cc = clean(code, 20).toUpperCase();
  if (!/^REF[A-Z0-9]{6}$/.test(cc)) return null;
  const rec = await rwdRec(env, cc);
  if (!rec) return null;
  if (!ph) return { err: "Please log in to use your referral reward" };
  if (rec.phone !== ph) return { err: "This reward belongs to another account" };
  if (await rwdUsed(env, rec)) return { err: "This reward has already been used" };
  return { c: cc, t: rec.t, v: rec.v, min: rec.min, max: rec.max, on: true };
}

async function myRewards(env, a) {
  const out = [];
  for (const c of (a.rewards || []).slice(-50)) {
    const r = await rwdRec(env, c);
    if (r) out.push({ c, t: r.t, v: r.v, min: r.min, max: r.max, rwd: true, used: await rwdUsed(env, r), created: r.created });
  }
  return out.reverse();
}

// Called when the admin marks a referred order Delivered (does not save the order itself).
async function rewardReferrer(env, o) {
  if (!o.ref || o.refDone) return;
  const st = JSON.parse((await env.JUINATURALS.get("state")) || "{}"), cfg = rwdCfg(st);
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const code = "REF" + Array.from(crypto.getRandomValues(new Uint8Array(6)), (x) => A[x % 32]).join("");
  await env.JUINATURALS.put("rc:" + code, JSON.stringify({ phone: o.ref, t: cfg.t, v: cfg.v, min: cfg.min, max: cfg.max, order: o.id, created: Date.now(), used: "" }));
  const ra = await getAcct(env, o.ref);
  if (ra) { ra.rewards = [...(ra.rewards || []), code].slice(-50); await putAcct(env, ra); }
  o.refDone = true;
  o.refReward = code;
}

const CANCELABLE = ["Awaiting payment", "Order placed"];

// Story videos: limits and file-type checks (we look at the first bytes, not the file name)
const REEL_MAX = 6, REEL_BYTES = 12 * 1024 * 1024;
const isMp4 = (u) => u.length >= 12 && String.fromCharCode(u[4], u[5], u[6], u[7]) === "ftyp";
const isWebm = (u) => u.length >= 4 && u[0] === 0x1a && u[1] === 0x45 && u[2] === 0xdf && u[3] === 0xa3;

export default {
  async fetch(rq, env) {
    const url = new URL(rq.url), path = url.pathname, m = rq.method;
    if (!env.JUINATURALS && path.startsWith("/api/")) return R({ error: "KV namespace JUINATURALS not bound" }, 500);

    if (path === "/api/state") {
      if (m === "GET") {
        const full = url.searchParams.has("full");
        if (full) { const dn = await adminDeny(rq, env); if (dn) return dn; }
        await sweepHolds(env);
        const st = JSON.parse((await env.JUINATURALS.get("state")) || "{}"), stk = await kvJ(env, "stock", {});
        for (const k in stk) { if (!st[k] || typeof st[k] !== "object") st[k] = {}; st[k].n = stk[k]; }
        const szs = await kvJ(env, "szstock", {});
        for (const k in st) if (st[k] && Array.isArray(st[k].sz)) st[k].sz.forEach((r) => { const v = szs[k] && szs[k][r.z]; if (v === undefined) delete r.n; else r.n = v; });
        st._pm = env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET ? "rzp" : "manual";
        if (!full) { // shoppers never need the bank account or inactive coupons
          if (st._cfg) { const { bank, ...pubCfg } = st._cfg; st._cfg = pubCfg; }
          if (Array.isArray(st._cp)) st._cp = st._cp.filter((c) => c && c.on);
        }
        return R(st);
      }
      if (m === "POST") {
        { const dn = await adminDeny(rq, env); if (dn) return dn; }
        if (url.searchParams.has("verify")) return R({ ok: 1 });
        const b = await rq.text();
        if (b.length > 250000) return R({ error: "Too large" }, 413);
        let sj; try { sj = JSON.parse(b); } catch { return R({ error: "Bad JSON" }, 400); }
        const ni = (v, a, z) => Math.min(Math.max(Math.round(+v) || 0, a), z);
        for (const k in sj) if (sj[k] && typeof sj[k] === "object" && !Array.isArray(sj[k])) {
          delete sj[k].n; // stock lives in its own keys
          if (Array.isArray(sj[k].sz)) {
            const seen = new Set();
            sj[k].sz = sj[k].sz.slice(0, 10).map((r) => ({ z: ni(r && r.z, 0, 10000), p: ni(r && r.p, 0, 1e6), m: ni(r && r.m, 0, 1e6), a: !(r && r.a === false) })).filter((r) => r.z > 0 && !seen.has(r.z) && seen.add(r.z));
          }
        }
        if (Array.isArray(sj._prods)) sj._prods = sj._prods.slice(0, 200).filter((x) => x && KEYRE.test(x.k)).map((x) => ({ k: x.k, n: clean(x.n, 80), i: clean(x.i, 8), c: clean(x.c, 20), h: ni(x.h, 0, 360), p: ni(x.p, 0, 1e6) }));
        const okImg = (u) => typeof u === "string" && u.length < 500 && /^https?:\/\/[^\s"'<>()\\]+$/i.test(u);
        for (const k in sj) if (KEYRE.test(k) && sj[k] && typeof sj[k] === "object" && !Array.isArray(sj[k])) {
          const x = sj[k];
          sj[k] = { a: !!x.a, p: ni(x.p, 0, 1e6), ...(x.m ? { m: ni(x.m, 0, 1e6) } : {}), ...(okImg(x.im) ? { im: x.im } : {}), ...(x.nm ? { nm: clean(x.nm, 80) } : {}), ...(x.ic ? { ic: clean(x.ic, 8) } : {}), ...(x.c ? { c: clean(x.c, 20) } : {}), ...(x.hide ? { hide: true } : {}), ...(x.fe ? { fe: true } : {}), ...(Array.isArray(x.sz) ? { sz: x.sz } : {}) };
        }
        if (sj._ship) sj._ship = { pune: ni(sj._ship.pune, 0, 1e5), mh: ni(sj._ship.mh, 0, 1e5), india: ni(sj._ship.india, 0, 1e5), free: ni(sj._ship.free, 0, 1e6) };
        if (Array.isArray(sj._cp)) sj._cp = sj._cp.slice(0, 60).map((c) => ({ c: clean(c.c, 20).toUpperCase(), t: c.t === "f" ? "f" : "p", v: ni(c.v, 0, 1e6), min: ni(c.min, 0, 1e6), max: ni(c.max, 0, 1e6), on: !!c.on })).filter((c) => c.c);
        if (sj._cfg) sj._cfg = { upn: clean(sj._cfg.upn, 40), bank: { name: clean((sj._cfg.bank || {}).name, 60), acc: /^\d{6,20}$/.test((sj._cfg.bank || {}).acc || "") ? sj._cfg.bank.acc : "", ifsc: /^[A-Za-z]{4}0[A-Za-z0-9]{6}$/.test((sj._cfg.bank || {}).ifsc || "") ? sj._cfg.bank.ifsc.toUpperCase() : "", bank: clean((sj._cfg.bank || {}).bank, 40) }, upi: /^[\w.\-]{2,40}@[a-zA-Z]{2,20}$/.test(sj._cfg.upi || "") ? sj._cfg.upi : "", open: sj._cfg.open !== false, msg: clean(sj._cfg.msg, 160), min: ni(sj._cfg.min, 0, 1e6), fssai: /^\d{14}$/.test(String(sj._cfg.fssai || "")) ? String(sj._cfg.fssai) : "", packed: clean(sj._cfg.packed, 40) };
        if (sj._ui) sj._ui = { ann: clean(sj._ui.ann, 160), heroT: clean(sj._ui.heroT, 120), heroD: clean(sj._ui.heroD, 300), color: /^#[0-9a-f]{6}$/i.test(sj._ui.color || "") ? sj._ui.color : "", wa: /^\d{10,15}$/.test(sj._ui.wa || "") ? sj._ui.wa : "", video: /^https:\/\/[^\s"'<>]+\.(mp4|webm)(\?[^\s"'<>]*)?$/i.test(sj._ui.video || "") ? sj._ui.video : "", quotes: clean(sj._ui.quotes, 900) };
        if (sj._det && typeof sj._det === "object") { const D2 = {}; for (const k of Object.keys(sj._det).slice(0, 200)) { const x = sj._det[k]; if (KEYRE.test(k) && x && typeof x === "object") D2[k] = { i: clean(x.i, 300), s: clean(x.s, 120), u: clean(x.u, 300) }; } sj._det = D2; }
        sj._wal = { p: ni((sj._wal || {}).p, 0, 25) }; sj._sub = { p: ni((sj._sub || {}).p, 0, 25) }; sj._rv = clean(sj._rv, 900);
        if (sj._fg) sj._fg = { min: ni(sj._fg.min, 0, 1e6), t: clean(sj._fg.t, 80) };
        if (sj._tier) sj._tier = { q: ni(sj._tier.q, 0, 50), p: ni(sj._tier.p, 0, 50) };
        if (sj._ref) sj._ref = { t: sj._ref.t === "p" ? "p" : "f", v: ni(sj._ref.v, 0, 1e6), min: ni(sj._ref.min, 0, 1e6), max: ni(sj._ref.max, 0, 1e6) };
        sj._trk = { h: [0, 1, 6, 12, 24, 168].includes(+(sj._trk || {}).h) ? +sj._trk.h : 168 }; // demand tracking interval (hours)
        await env.JUINATURALS.put("state", JSON.stringify(sj));
        return R({ ok: 1 });
      }
      return R({ error: "Method not allowed" }, 405);
    }

    // Admin: set or top up stock.  { set: { key: number | null }, add: { key: number } }
    if (path === "/api/stock" && m === "POST") {
      { const dn = await adminDeny(rq, env); if (dn) return dn; }
      const b = await rq.json().catch(() => null);
      if (!b) return R({ error: "Bad request" }, 400);
      const stk = await kvJ(env, "stock", {});
      for (const [k, v] of Object.entries(b.set || {})) {
        if (!KEYRE.test(k)) continue;
        if (v === null || v === "") { delete stk[k]; continue; }
        const n = Math.floor(+v);
        if (Number.isFinite(n) && n >= 0 && n <= 1e6) stk[k] = n;
      }
      for (const [k, v] of Object.entries(b.add || {})) {
        const n = Math.floor(+v);
        if (KEYRE.test(k) && Number.isFinite(n) && n !== 0 && Math.abs(n) <= 1e6) stk[k] = Math.max(0, (stk[k] ?? 0) + n);
      }
      await env.JUINATURALS.put("stock", JSON.stringify(stk));
      const szs = await kvJ(env, "szstock", {});
      for (const [k, o] of Object.entries(b.setz || {})) {
        if (!KEYRE.test(k) || !o || typeof o !== "object") continue;
        for (const [z, v] of Object.entries(o)) {
          const zi = Math.floor(+z); if (!(zi > 0 && zi <= 10000)) continue;
          if (v === null || v === "") { if (szs[k]) { delete szs[k][zi]; if (!Object.keys(szs[k]).length) delete szs[k]; } continue; }
          const n = Math.floor(+v); if (Number.isFinite(n) && n >= 0 && n <= 1e6) (szs[k] ||= {})[zi] = n;
        }
      }
      for (const [k, o] of Object.entries(b.addz || {})) {
        if (!KEYRE.test(k) || !o || typeof o !== "object") continue;
        for (const [z, v] of Object.entries(o)) { const zi = Math.floor(+z), n = Math.floor(+v); if (zi > 0 && n && Math.abs(n) <= 1e6) (szs[k] ||= {})[zi] = Math.max(0, (szs[k][zi] ?? 0) + n); }
      }
      await env.JUINATURALS.put("szstock", JSON.stringify(szs));
      return R({ ok: 1, stock: stk, szstock: szs });
    }

    // Shoppers' activity: searches, cart adds, checkout starts and a snapshot of the current cart.
    if (path === "/api/ev" && m === "POST") {
      const raw = await rq.text();
      if (raw.length > 6000) return R({ ok: 0 }, 413);
      let b; try { b = JSON.parse(raw); } catch { return R({ ok: 0 }, 400); }
      const sid = String((b && b.sid) || "");
      if (!/^[a-z0-9]{8,24}$/i.test(sid)) return R({ ok: 0 }, 400);
      const evs = Array.isArray(b.ev) ? b.ev.slice(0, 40) : [], cin = Array.isArray(b.cart) ? b.cart.slice(0, 40) : null;
      if (!evs.length && !cin) return R({ ok: 1 });
      const dem = await demLoad(env);
      for (const e of evs) {
        if (!e || !["s", "a", "c"].includes(e.t)) continue;
        const ks = (Array.isArray(e.k) ? e.k : []).slice(0, 12).filter((k) => typeof k === "string" && KEYRE.test(k));
        if (e.t === "s" && !ks.length) { const w = clean(e.q, 40).toLowerCase(); if (w.length >= 2) dem.miss[w] = (dem.miss[w] || 0) + 1; continue; }
        for (const k of ks) demBump(dem, k, e.t);
      }
      if (cin) {
        const items = cin.map((x) => (Array.isArray(x) ? [clean(x[0], 25), [50, 100, 250].includes(+x[1]) ? +x[1] : 100, Math.min(Math.max(parseInt(x[2]) || 1, 1), 20)] : null)).filter((x) => x && KEYRE.test(x[0]));
        if (items.length) dem.live[sid] = { t: Date.now(), i: items }; else delete dem.live[sid];
      }
      await demSave(env, dem);
      return R({ ok: 1 });
    }

    // Admin: demand report.  GET /api/demand?days=7   POST /api/demand?reset=1
    if (path === "/api/demand") {
      { const dn = await adminDeny(rq, env); if (dn) return dn; }
      if (m === "POST" && url.searchParams.has("reset")) { await env.JUINATURALS.delete("dem"); return R({ ok: 1 }); }
      if (m !== "GET") return R({ error: "Method not allowed" }, 405);
      const days = Math.min(Math.max(parseInt(url.searchParams.get("days")) || 7, 1), 30), cut = istDay(Date.now() - (days - 1) * 864e5);
      const dem = await demLoad(env), agg = {}, cart = {}, now = Date.now();
      for (const [d, row] of Object.entries(dem.d)) {
        if (d < cut) continue;
        for (const [k, v] of Object.entries(row)) { const a = (agg[k] ||= { s: 0, a: 0, c: 0, o: 0 }); a.s += v.s; a.a += v.a; a.c += v.c; a.o += v.o; }
      }
      let carts = 0;
      for (const L of Object.values(dem.live)) {
        if (now - L.t > 3 * 864e5) continue;
        carts++;
        for (const [k, , q] of L.i) { const c = (cart[k] ||= { q: 0, n: 0 }); c.q += q; c.n++; }
      }
      const miss = Object.entries(dem.miss).sort((x, y) => y[1] - x[1]).slice(0, 20);
      return R({ days, agg, cart, carts, miss, stock: await kvJ(env, "stock", {}), since: dem.since || "" });
    }

    // Back-in-stock requests.  POST {k, ph} (public) saves one; GET (admin) lists; POST {clear: k} (admin) empties one product.
    if (path === "/api/notify") {
      if (m === "GET") { const dn = await adminDeny(rq, env); if (dn) return dn; return R(await kvJ(env, "nfy", {})); }
      if (m !== "POST") return R({ error: "Method not allowed" }, 405);
      const b = await rq.json().catch(() => null);
      if (!b) return R({ error: "Bad request" }, 400);
      const nf = await kvJ(env, "nfy", {});
      if (b.clear) { const dn = await adminDeny(rq, env); if (dn) return dn; if (KEYRE.test(String(b.clear))) delete nf[b.clear]; await env.JUINATURALS.put("nfy", JSON.stringify(nf)); return R({ ok: 1 }); }
      const k = String(b.k || ""), ph = String(b.ph || "").replace(/\D/g, "").slice(-10);
      if (!KEYRE.test(k) || !/^[6-9]\d{9}$/.test(ph)) return R({ error: "Please enter a valid 10-digit mobile number" }, 400);
      const L = nf[k] || [];
      if (!L.includes(ph)) L.push(ph);
      nf[k] = L.slice(-500);
      await env.JUINATURALS.put("nfy", JSON.stringify(nf));
      return R({ ok: 1 });
    }

    if (path === "/api/quote" && m === "POST") {
      const b = await rq.json().catch(() => ({})), st = JSON.parse((await env.JUINATURALS.get("state")) || "{}");
      const ex = await rwdFor(env, b.code, await who(rq, env));
      if (ex && ex.err) return R({ ok: false, msg: ex.err });
      const q = quote(st, b.items, b.code, ex);
      if (q.err) return R({ ok: false, msg: q.err });
      return R(q.disc ? { ok: true, disc: q.disc, bulk: q.bulk } : { ok: false, msg: q.msg || "Coupon not applicable" });
    }

    /**
     * Unified WhatsApp-First OTP Request (with automatic Email Fallback if WhatsApp not registered)
     * POST /api/otp/request { phone, email? }
     */
    if (path === "/api/otp/request" && m === "POST") {
      const b = await rq.json().catch(() => ({}));
      const ph = clean(b.phone, 10).replace(/\D/g, "");
      const providedEmail = clean(b.email, 80).toLowerCase();
      if (!/^[6-9]\d{9}$/.test(ph)) return R({ error: "Enter a valid 10-digit Indian mobile number" }, 400);

      const t = await throttle(env, rq, ph);
      if (t) return R({ error: t }, 429);

      const existingAcct = await getAcct(env, ph);
      // SECURITY: existing accounts always get OTP on the email already on file (prevents account takeover)
      const targetEmail = existingAcct?.email || (EMAIL.test(providedEmail) ? providedEmail : "");
      const otp = otp6();

      // 1. Try WhatsApp OTP first
      const waRes = await sendWhatsAppOtp(env, ph, otp);
      if (waRes.ok) {
        await env.JUINATURALS.put(
          "otp:" + ph,
          JSON.stringify({ ch: "whatsapp", em: targetEmail, h: await hmac(await sec(env), ph + ":" + otp), n: 0 }),
          { expirationTtl: 600 }
        );
        return R({
          ok: true,
          channel: "whatsapp",
          message: `OTP sent to WhatsApp registered on +91 ${ph}`,
          ...(waRes.dev ? { devOtp: otp } : {})
        });
      }

      // 2. If WhatsApp is NOT registered on this number -> fallback to Email
      if (waRes.notRegistered || waRes.notConfigured) {
        const why = waRes.notRegistered ? `WhatsApp is not registered on +91 ${ph}.` : "WhatsApp OTP is not available right now.";
        if (!EMAIL.test(targetEmail)) {
          return R({ ok: false, needEmail: true, warning: why + " Please enter your Email ID to receive your OTP." }, 422);
        }

        const mailRes = await sendMail(env, targetEmail, otp);
        if (mailRes.err) return R({ error: mailRes.err }, 502);

        await env.JUINATURALS.put(
          "otp:" + ph,
          JSON.stringify({ ch: "email", em: targetEmail, h: await hmac(await sec(env), ph + ":" + otp), n: 0 }),
          { expirationTtl: 600 }
        );
        return R({
          ok: true,
          channel: "email",
          maskedEmail: mask(targetEmail),
          warning: `${why} OTP has been sent to ${mask(targetEmail)}.`,
          ...(mailRes.dev ? { devOtp: otp } : {})
        });
      }

      return R({ error: waRes.err || "Could not send OTP right now. Please try again." }, 502);
    }

    /**
     * Unified OTP Verification (Logs in existing user OR creates account seamlessly)
     * POST /api/otp/verify { phone, otp, email? }
     */
    if (path === "/api/otp/verify" && m === "POST") {
      const b = await rq.json().catch(() => ({}));
      const ph = clean(b.phone, 10).replace(/\D/g, "");
      const code = clean(b.otp, 6).replace(/\D/g, "");
      const providedEmail = clean(b.email, 80).toLowerCase();

      if (!/^[6-9]\d{9}$/.test(ph) || !/^\d{6}$/.test(code)) {
        return R({ error: "Enter your 10-digit mobile number and 6-digit OTP" }, 400);
      }

      const key = "otp:" + ph;
      const rec = JSON.parse((await env.JUINATURALS.get(key)) || "null");
      if (!rec) return R({ error: "OTP expired. Please tap Send OTP again." }, 400);
      if (rec.n >= 5) {
        await env.JUINATURALS.delete(key);
        return R({ error: "Too many wrong attempts. Please request a new OTP." }, 429);
      }
      if (!same(rec.h, await hmac(await sec(env), ph + ":" + code))) {
        rec.n++;
        await env.JUINATURALS.put(key, JSON.stringify(rec), { expirationTtl: 600 });
        return R({ error: "Incorrect OTP. Please check and try again." }, 401);
      }
      await env.JUINATURALS.delete(key);

      let acct = await getAcct(env, ph);
      const resolvedEmail = EMAIL.test(providedEmail) ? providedEmail : (rec.em || "");
      let isNew = false;

      if (!acct) {
        isNew = true;
        acct = {
          phone: ph,
          name: "",
          email: resolvedEmail,
          waVerified: rec.ch === "whatsapp",
          emailOk: rec.ch === "email",
          addrs: [],
          created: Date.now()
        };
        await putAcct(env, acct);
      } else {
        if (!acct.email && resolvedEmail) acct.email = resolvedEmail;
        if (rec.ch === "whatsapp") acct.waVerified = true;
        if (rec.ch === "email") acct.emailOk = true;
        await putAcct(env, acct);
      }

      return R({
        ok: true,
        isNew,
        channel: rec.ch,
        token: await mkTok(env, ph),
        profile: { name: acct.name, email: acct.email, phone: acct.phone, addrs: acct.addrs || [] }
      });
    }

    if (path === "/api/order" && m === "POST") {
      const ph = await who(rq, env);
      if (!ph) return R({ error: "Please verify your mobile OTP to place an order" }, 401);
      const acct = await getAcct(env, ph), b = await rq.json().catch(() => null);
      if (!b || !Array.isArray(b.items) || !b.items.length) return R({ error: "Bad request" }, 400);
      const ad = acct && (acct.addrs || [])[+b.addr || 0];
      if (!acct || acct.name.length < 2 || !ad || !/^\d{6}$/.test(ad.pin) || ad.addr.length < 8) {
        return R({ error: "Please complete your name and delivery address first" }, 400);
      }
      const cu = { name: acct.name, phone: ph, email: acct.email || "", addr: ad.addr, pin: ad.pin };
      const st = JSON.parse((await env.JUINATURALS.get("state")) || "{}");
      const ex = await rwdFor(env, b.code, ph);
      if (ex && ex.err) return R({ error: ex.err }, 400);
      await sweepHolds(env);
      const q = quote(st, b.items, b.code, ex, await kvJ(env, "stock", {}), await kvJ(env, "szstock", {}));
      if (st._cfg && st._cfg.open === false) return R({ error: st._cfg.msg || "We are not taking orders right now. Please check back soon." }, 503);
      if (q.err) return R({ error: q.err }, 409);
      if (b.code && q.msg) return R({ error: q.msg }, 400);
      const { sub, lines, cart } = q, c = { ...SH, ...(st._ship || {}) };
      if (st._cfg && +st._cfg.min > 0 && sub < +st._cfg.min) return R({ error: "Minimum order value is \u20b9" + st._cfg.min }, 400);
      const xs = b.subs && +(st._sub || {}).p > 0 ? Math.floor((sub * Math.min(+st._sub.p, 50)) / 100) : 0, net = Math.max(0, Math.round(sub - q.disc - (q.bulk || 0) - xs)), ship = net >= (+c.free || 0) ? 0 : Math.round(+c[zone(cu.pin)] || 0);
      const wal = b.wal && +acct.wallet > 0 ? Math.min(Math.floor(acct.wallet), Math.max(0, net - 1)) : 0;
      if (!(net + ship >= 1)) return R({ error: "Your order total could not be calculated. Please refresh the page and try again." }, 400);
      let id = "";
      for (let tries = 0; tries < 6; tries++) {
        id = "JN" + Date.now().toString(36).toUpperCase().slice(-6) + Math.random().toString(36).slice(2, 4).toUpperCase();
        if (!(await env.JUINATURALS.get("order:" + id))) break;
      }
      const o = { id, cust: cu, items: lines, cart, sub, ship, disc: q.disc + (q.bulk || 0) + xs, bulk: q.bulk || 0, subs: xs > 0, wal, code: q.cc, total: net + ship - wal, paid: false, status: "", history: [], created: Date.now() };
      if (b.gm) o.gm = clean(b.gm, 200);
      { const F = st._fg || {}; if (+F.min > 0 && F.t && net >= +F.min) o.fg = clean(F.t, 80); }
      push(o, "Awaiting payment");
      const hold = await takeStock(env, cart); // reserve the packs for this order
      if (hold.err) return R({ error: hold.err }, 409);
      o.held = true;
      if (wal) { acct.wallet = Math.floor(acct.wallet) - wal; await putAcct(env, acct); }
      if (ex) {
        o.rcode = ex.c;
        const rr = await rwdRec(env, ex.c);
        if (rr) { rr.used = id; await env.JUINATURALS.put("rc:" + ex.c, JSON.stringify(rr)); }
      }
      const by = await refAttach(env, acct, ph, ad, b.ref);
      if (by) {
        o.ref = by;
        acct.refOrder = id; acct.refBy = by;
        await putAcct(env, acct);
        const rl = JSON.parse((await env.JUINATURALS.get("rl:" + by)) || "[]"); rl.push(id);
        await env.JUINATURALS.put("rl:" + by, JSON.stringify(rl.slice(-300)));
      }
      const ix = JSON.parse((await env.JUINATURALS.get("u:" + ph)) || "[]"); ix.push(id);
      await env.JUINATURALS.put("u:" + ph, JSON.stringify(ix.slice(-300)));
      await ordIdx(env, id);
      if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) { await putOrder(env, o); await addHold(env, id, 12 * 3600 * 1000); await demOrder(env, cart); return R({ mode: "manual", id, total: o.total, wal: o.wal || 0 }); }
      let rz = {}, rzOk = false;
      try {
        const r = await fetch("https://api.razorpay.com/v1/orders", {
          method: "POST",
          headers: { authorization: rzAuth(env), "content-type": "application/json" },
          body: JSON.stringify({ amount: toPaise(o.total), currency: "INR", receipt: id, notes: { order: id, phone: ph } }),
        });
        rz = await r.json().catch(() => ({}));
        rzOk = r.ok && !!rz.id;
        if (!rzOk) console.log("Razorpay order error", r.status, JSON.stringify(rz.error || rz));
      } catch (e) { console.log("Razorpay order exception", String(e)); }
      if (!rzOk) { await releaseStock(env, o); return R({ error: "Payment service is unavailable. Please try again in a minute or order on WhatsApp." }, 502); }
      o.rzp = rz.id;
      await putOrder(env, o);
      await env.JUINATURALS.put("rz:" + rz.id, id);
      await addHold(env, id);
      await demOrder(env, cart);
      return R({ id, rzp: rz.id, key: env.RAZORPAY_KEY_ID, amount: toPaise(o.total), total: o.total, wal: o.wal || 0 });
    }

    if (path === "/api/verify" && m === "POST") {
      const b = await rq.json().catch(() => null);
      const o = b && (await getOrder(env, clean(b.id, 20)));
      if (!o || !o.rzp || !env.RAZORPAY_KEY_SECRET) return R({ error: "Order not found" }, 404);
      if (o.paid) return R({ ok: 1, id: o.id });
      const pid = clean(b.pid, 60);
      const exp = await hmac(env.RAZORPAY_KEY_SECRET, o.rzp + "|" + pid);
      if (same(exp, clean(b.sig, 100))) { await markPaid(env, o, pid); return R({ ok: 1, id: o.id }); }
      // No valid signature (some UPI app flows do not return one): ask Razorpay directly.
      if (pid && (await rzConfirm(env, o, pid))) { await markPaid(env, o, pid); return R({ ok: 1, id: o.id }); }
      return R({ error: "Signature mismatch" }, 400);
    }

    // Customer-side "did my payment go through?" check. Used when the Razorpay window was closed or the
    // UPI app was slow, and as a backup if the webhook is not set up. Asks Razorpay, never trusts the browser.
    if (path === "/api/paystatus" && m === "POST") {
      const ph = await who(rq, env); if (!ph) return R({ error: "Please log in" }, 401);
      const b = await rq.json().catch(() => ({})), o = await getOrder(env, clean(b.id, 20));
      if (!o || o.cust.phone !== ph) return R({ error: "Order not found" }, 404);
      if (o.paid) return R({ paid: true, id: o.id });
      if (o.rzp && env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET) {
        try {
          const r = await fetch(`https://api.razorpay.com/v1/orders/${o.rzp}/payments`, { headers: { authorization: rzAuth(env) } });
          const j = await r.json().catch(() => ({}));
          const hit = (j.items || []).find((x) => x.status === "captured" && x.amount === toPaise(o.total));
          if (hit) { await markPaid(env, o, hit.id); return R({ paid: true, id: o.id }); }
        } catch (e) { console.log("paystatus error", String(e)); }
      }
      return R({ paid: false, id: o.id, status: o.status });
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

    if (path === "/api/me" && m === "GET") {
      const ph = await who(rq, env); if (!ph) return R({ error: "Please log in" }, 401);
      const a = await getAcct(env, ph); if (!a) return R({ error: "No account" }, 404);
      const ix = JSON.parse((await env.JUINATURALS.get("u:" + ph)) || "[]").slice(-200);
      const cut = Date.now() - 4 * 365 * 864e5;
      const os = (await Promise.all(ix.map((i) => getOrder(env, i)))).filter((o) => o && o.created > cut).sort((x, y) => y.created - x.created).map(pub);
      const rewards = (await myRewards(env, a)).filter((r) => !r.used).map(({ used, created, ...x }) => x);
      return R({ profile: { name: a.name, email: a.email, phone: a.phone, addrs: a.addrs || [] }, orders: os, rewards, wallet: Math.floor(a.wallet || 0) });
    }

    if (path === "/api/referral" && m === "GET") {
      const ph = await who(rq, env); if (!ph) return R({ error: "Please log in" }, 401);
      const a = await getAcct(env, ph); if (!a) return R({ error: "No account" }, 404);
      const code = await refCodeFor(env, ph);
      const cfg = rwdCfg(JSON.parse((await env.JUINATURALS.get("state")) || "{}"));
      const ids = JSON.parse((await env.JUINATURALS.get("rl:" + ph)) || "[]").slice(-100);
      const friends = (await Promise.all(ids.map((i) => getOrder(env, i)))).filter(Boolean)
        .sort((x, y) => y.created - x.created)
        .map((o) => ({ f: maskPh(o.cust.phone), t: o.created, s: o.refDone ? "rewarded" : o.status === "Cancelled" ? "cancelled" : "pending" }));
      const rewards = (await myRewards(env, (await getAcct(env, ph)) || a)).map(({ created, ...x }) => x);
      return R({ code, reward: { t: cfg.t, v: cfg.v, min: cfg.min, max: cfg.max }, friends, rewards });
    }

    if (path === "/api/profile" && m === "POST") {
      const ph = await who(rq, env); if (!ph) return R({ error: "Please log in" }, 401);
      const a = await getAcct(env, ph), b = await rq.json().catch(() => ({}));
      if (!a) return R({ error: "No account" }, 404);
      a.name = clean(b.name, 60) || a.name;
      const newEm = clean(b.email, 80).toLowerCase();
      if (EMAIL.test(newEm)) a.email = newEm;
      const na = (Array.isArray(b.addrs) ? b.addrs : []).slice(0, 5).map((x) => ({ addr: clean(x.addr, 250), pin: clean(x.pin, 6) })).filter((x) => x.addr);
      if (na.some((x) => !/^\d{6}$/.test(x.pin))) return R({ error: "Each address needs a 6-digit pincode" }, 400);
      a.addrs = na;
      await putAcct(env, a);
      return R({ ok: 1, profile: { name: a.name, email: a.email, phone: a.phone, addrs: a.addrs } });
    }

    if (path === "/api/cancel" && m === "POST") {
      const ph = await who(rq, env); if (!ph) return R({ error: "Please log in" }, 401);
      const b = await rq.json().catch(() => ({})), o = await getOrder(env, clean(b.id, 20));
      if (!o || o.cust.phone !== ph) return R({ error: "Order not found" }, 404);
      if (!CANCELABLE.includes(o.status)) return R({ error: "This order is already packed or shipped. Please WhatsApp us." }, 400);
      const online = !!(o.paid && o.rzp && o.pid && o.pid !== "manual" && env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
      if (online) {
        const r = await fetch(`https://api.razorpay.com/v1/payments/${o.pid}/refund`, {
          method: "POST",
          headers: { authorization: rzAuth(env), "content-type": "application/json" },
          body: JSON.stringify({ amount: toPaise(o.total), notes: { order: o.id } }),
        });
        if (!r.ok) return R({ error: "Refund could not be started. Please WhatsApp us." }, 502);
      }
      push(o, "Cancelled", o.paid ? (online ? "Refund initiated by customer cancellation" : "Cancelled by customer after payment. Owner to refund manually") : "Cancelled by customer");
      await releaseStock(env, o);
      await putOrder(env, o);
      return R({ ok: 1 });
    }

    // Customer tells us they paid by UPI / bank transfer (owner verifies and marks the order paid).
    if (path === "/api/paynote" && m === "POST") {
      const ph = await who(rq, env); if (!ph) return R({ error: "Please log in" }, 401);
      const b = await rq.json().catch(() => ({})), o = await getOrder(env, clean(b.id, 20));
      if (!o || o.cust.phone !== ph) return R({ error: "Order not found" }, 404);
      if (o.paid) return R({ ok: 1 });
      if (o.status !== "Awaiting payment") return R({ error: "This order is not awaiting payment" }, 400);
      const u = clean(b.utr, 30).replace(/\s/g, "");
      if (!/^[A-Za-z0-9]{8,30}$/.test(u)) return R({ error: "Enter the UPI reference / UTR number from your payment app (usually 12 digits)" }, 400);
      // One UPI reference can only belong to one order (stops the same payment being claimed twice)
      const uk = "utr:" + u.toUpperCase(), prevOrd = await env.JUINATURALS.get(uk);
      if (prevOrd && prevOrd !== o.id) return R({ error: "This reference number was already used for another order. Please check it in your payment app." }, 400);
      await env.JUINATURALS.put(uk, o.id, { expirationTtl: 90 * 86400 });
      o.utr = u; o.history.push({ s: o.status, t: Date.now(), n: "Customer reported payment, ref " + u });
      await putOrder(env, o);
      return R({ ok: 1 });
    }

    // Re-open the online payment of an unpaid Razorpay order.
    if (path === "/api/repay" && m === "POST") {
      const ph = await who(rq, env); if (!ph) return R({ error: "Please log in" }, 401);
      const b = await rq.json().catch(() => ({})), o = await getOrder(env, clean(b.id, 20));
      if (!o || o.cust.phone !== ph || !o.rzp || o.paid || o.status !== "Awaiting payment") return R({ error: "This order cannot be paid online now" }, 400);
      return R({ id: o.id, rzp: o.rzp, key: env.RAZORPAY_KEY_ID, amount: toPaise(o.total), total: o.total, wal: o.wal || 0 });
    }

    if (path === "/api/track" && m === "GET") {
      const tk = "trkf:" + (rq.headers.get("cf-connecting-ip") || "x"), tn = +((await env.JUINATURALS.get(tk)) || 0);
      if (tn >= 15) return R({ error: "Too many attempts. Please try again in an hour." }, 429);
      const o = await getOrder(env, clean(url.searchParams.get("id"), 20).toUpperCase());
      if (!o || o.cust.phone !== clean(url.searchParams.get("phone"), 10)) {
        await env.JUINATURALS.put(tk, String(tn + 1), { expirationTtl: 3600 });
        return R({ error: "Order not found. Check the order ID and mobile number." }, 404);
      }
      return R({ id: o.id, paid: o.paid, status: o.status, items: o.items, ship: o.ship, total: o.total, courier: o.courier, awb: o.awb, url: o.url, history: o.history, utr: o.utr || "", created: o.created });
    }

    if (path === "/api/orders" && m === "GET") {
      { const dn = await adminDeny(rq, env); if (dn) return dn; }
      const lim = Math.min(Math.max(parseInt(url.searchParams.get("limit")) || 100, 1), 300);
      let ids = JSON.parse((await env.JUINATURALS.get("oidx")) || "[]").reverse().slice(0, 400);
      if (ids.length < 400) { // orders created before the index existed
        const seen = new Set(ids); let cursor;
        for (let i = 0; i < 5; i++) {
          const l = await env.JUINATURALS.list({ prefix: "order:", cursor, limit: 1000 });
          for (const k of l.keys) { const x = k.name.slice(6); if (!seen.has(x)) { seen.add(x); ids.push(x); } }
          if (l.list_complete) break; cursor = l.cursor;
        }
      }
      const all = (await Promise.all(ids.slice(0, 300).map((i) => getOrder(env, i)))).filter(Boolean);
      return R(all.sort((a, b) => b.created - a.created).slice(0, lim).map(({ newAcct, ...x }) => x));
    }

    if (path === "/api/status" && m === "POST") {
      { const dn = await adminDeny(rq, env); if (dn) return dn; }
      const b = await rq.json().catch(() => null);
      const o = b && (await getOrder(env, clean(b.id, 20)));
      if (!o || !STATUS.includes(b.status)) return R({ error: "Bad request" }, 400);
      o.courier = clean(b.courier, 40); o.awb = clean(b.awb, 40); o.url = /^https?:\/\//.test(b.url || "") ? clean(b.url, 300) : "";
      const pn = b.paid === true && !o.paid; if (pn) { o.paid = true; o.pid = o.pid || "manual"; }
      push(o, b.status, [o.courier, o.awb].filter(Boolean).join(" ") + (pn ? " Payment confirmed by owner" : ""));
      if (b.status === "Cancelled") await releaseStock(env, o);
      else if (o.held && o.released) { // an order was brought back from Cancelled: reserve its stock again
        const h = await takeStock(env, o.cart, true);
        o.released = false; o.expired = false;
        if (h.short.length) { const last = o.history[o.history.length - 1]; last.n = (last.n + " Stock short for: " + h.short.join(", ")).trim(); }
      }
      if (b.status === "Delivered") await rewardReferrer(env, o);
      if (b.status === "Delivered" && o.paid && !o.cbDone) {
        const wp = +((JSON.parse((await env.JUINATURALS.get("state")) || "{}"))._wal || {}).p || 0, cb = Math.floor(Math.max(0, (o.sub || 0) - (o.disc || 0) - (o.wal || 0)) * wp / 100);
        if (cb > 0) { const wa = await getAcct(env, o.cust.phone); if (wa) { wa.wallet = (wa.wallet || 0) + cb; await putAcct(env, wa); o.cb = cb; } }
        o.cbDone = true;
      }
      await putOrder(env, o);
      return R({ ok: 1 });
    }

    // ===== Story videos: small muted videos the owner uploads in Admin; the home page plays them in a loop =====
    // KV keys: "reels" = [{id, t, on, ct, sz, ts}] (order = play order) and "vid:<id>" = the video bytes.
    if (path === "/api/reels") {
      const all = url.searchParams.has("all");
      if (all || m === "POST") { const dn = await adminDeny(rq, env); if (dn) return dn; }
      if (m === "GET") {
        const L = await kvJ(env, "reels", []);
        const out = (all ? L : L.filter((r) => r.on)).map((r) => ({ id: r.id, t: r.t, on: r.on, sz: r.sz, ct: r.ct }));
        return new Response(JSON.stringify({ reels: out }), { headers: { ...J, "cache-control": all ? "no-store" : "public, max-age=30" } });
      }
      if (m === "POST") { // upload: raw video bytes in the body, title in ?name=
        const L = await kvJ(env, "reels", []);
        if (L.length >= REEL_MAX) return R({ error: "You can keep up to " + REEL_MAX + " videos. Delete one first." }, 400);
        const len = +(rq.headers.get("content-length") || 0);
        if (len > REEL_BYTES) return R({ error: "Video is too large. Keep it under " + (REEL_BYTES >> 20) + " MB (720p is plenty)." }, 413);
        const buf = await rq.arrayBuffer();
        if (!buf.byteLength || buf.byteLength > REEL_BYTES) return R({ error: "Video is empty or larger than " + (REEL_BYTES >> 20) + " MB." }, 413);
        const u8 = new Uint8Array(buf, 0, Math.min(16, buf.byteLength));
        const ct = isMp4(u8) ? "video/mp4" : isWebm(u8) ? "video/webm" : "";
        if (!ct) return R({ error: "Please upload an .mp4 or .webm video." }, 400);
        const id = "v" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        await env.JUINATURALS.put("vid:" + id, buf);
        L.push({ id, t: clean(url.searchParams.get("name"), 40) || "Story " + (L.length + 1), on: true, ct, sz: buf.byteLength, ts: Date.now() });
        await env.JUINATURALS.put("reels", JSON.stringify(L));
        return R({ ok: 1, id });
      }
      return R({ error: "Method not allowed" }, 405);
    }
    if (path === "/api/reels/edit" && m === "POST") { // { id, t?, on?, move?: -1|1, del?: true }
      { const dn = await adminDeny(rq, env); if (dn) return dn; }
      const b = await rq.json().catch(() => null), L = await kvJ(env, "reels", []), i = b ? L.findIndex((r) => r.id === b.id) : -1;
      if (i < 0) return R({ error: "Video not found" }, 404);
      if (b.del) { await env.JUINATURALS.delete("vid:" + L[i].id); L.splice(i, 1); }
      else {
        if (typeof b.t === "string") L[i].t = clean(b.t, 40) || L[i].t;
        if (typeof b.on === "boolean") L[i].on = b.on;
        if (b.move === -1 && i > 0) [L[i - 1], L[i]] = [L[i], L[i - 1]];
        if (b.move === 1 && i < L.length - 1) [L[i + 1], L[i]] = [L[i], L[i + 1]];
      }
      await env.JUINATURALS.put("reels", JSON.stringify(L));
      return R({ ok: 1, reels: L.map((r) => ({ id: r.id, t: r.t, on: r.on, sz: r.sz, ct: r.ct })) });
    }
    if (path.startsWith("/media/") && m === "GET") {
      if (!env.JUINATURALS) return new Response("Not found", { status: 404 });
      const id = path.slice(7);
      if (!/^v[a-z0-9]{6,24}$/.test(id)) return new Response("Not found", { status: 404 });
      const buf = await env.JUINATURALS.get("vid:" + id, { type: "arrayBuffer", cacheTtl: 3600 });
      if (!buf) return new Response("Not found", { status: 404 });
      const n = buf.byteLength, u8 = new Uint8Array(buf, 0, Math.min(16, n));
      const H = { "content-type": isWebm(u8) ? "video/webm" : "video/mp4", "accept-ranges": "bytes", "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" };
      const rg = /^bytes=(\d*)-(\d*)$/.exec(rq.headers.get("range") || "");
      if (rg && (rg[1] || rg[2])) { // browsers (Safari especially) ask for video in byte ranges
        let a = rg[1] === "" ? Math.max(0, n - +rg[2]) : +rg[1], z = rg[1] === "" || rg[2] === "" ? n - 1 : Math.min(+rg[2], n - 1);
        if (a > z || a >= n) return new Response(null, { status: 416, headers: { ...H, "content-range": "bytes */" + n } });
        return new Response(buf.slice(a, z + 1), { status: 206, headers: { ...H, "content-range": `bytes ${a}-${z}/${n}`, "content-length": String(z - a + 1) } });
      }
      return new Response(buf, { headers: { ...H, "content-length": String(n) } });
    }

    if (path === "/" || path === "/index.html")
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60", "x-content-type-options": "nosniff", "x-frame-options": "SAMEORIGIN", "referrer-policy": "strict-origin-when-cross-origin" } });
    return new Response("Not found", { status: 404 });
  },
};
