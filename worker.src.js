// Sri Lankan Food Ordering — Cloudflare Worker (single file, no dependencies).
//
// One ordering page per vendor. Customers browse the week's menu, build a
// pack (pick exactly N curries), check delivery, and order with e-transfer.
// Vendors see orders on their phone and work two independent tracks:
// payment (awaiting_payment -> paid, or cancelled/refunded) and
// fulfilment (received -> preparing -> ready -> delivered/picked_up).
// A second vendor (e.g. Grandma Menu) is just another row in `vendors`.
//
// API: POST /actions { action, args }  (same contract as the other
// prishanfernando.com apps). MCP: POST /mcp (Streamable HTTP, MCP
// protocol 2025-03-26, Bearer <redacted>). Static: GET / serves the SPA
// (the vendors directory; ?vendor=<slug> opens one vendor's ordering
// page; /admin opens the admin login), GET /flyer.jpg serves the Ambula
// menu flyer.
//
// The flyer image is embedded below as base64 (FLYER_B64) by build.py;
// worker.src.js ships with the __FLYER_B64__ placeholder.

// Replaced at build time (build.py) with the base64 JPEG of flyer.jpg.
const FLYER_B64 = "__FLYER_B64__";

const GUIDE = `# Sri Lankan Food Ordering — guide

One ordering page per vendor, for the home food vendors in the WhatsApp
group "SriLankan FOOD in BC, Canada". Customers order on the web instead of
by WhatsApp message; vendors see and process orders on their phone.

## How a vendor sells (the pattern from the flyers)

- One special a week, cooked for a single day (e.g. Ambula's Friday packs,
  Grandma's Saturday special). The menu is for that day only.
- Order deadline the day before, 6 PM. After the deadline the page shows
  orders closed for the week — the vendor publishes next week's menu.
- Pack pricing, not per-dish: any 5 curries for $65, or all 7 for $90,
  with freebies bundled in (papadam, moru chilly, omelette).
- Free delivery in a defined area (e.g. within 15 km of Ross Park,
  Vancouver). The site checks the customer's postal code and the vendor
  confirms delivery on the order. Customers can also choose pickup and
  collect the order from the vendor — no delivery address needed.
- Payment is by e-transfer: the customer sends it to the vendor's email
  with the order number in the message. The order stays "awaiting payment"
  until the vendor taps to confirm the transfer arrived. Customers can
  also choose cash: they pay in cash on delivery or pickup, and no
  e-transfer details are shown for cash orders.

## Vendor workflow

1. Publish the week's menu (label, date, deadline, dishes with prices,
   packs, and the flyer photo from the WhatsApp post) — or send the
   flyer and have it set up for you.
2. Orders arrive in the Vendor view with customer name, pack, dishes
   picked, address and phone. When WhatsApp is configured, the vendor
   also gets a WhatsApp message with the order details the moment it is
   placed; the Vendor view shows whether it went out (sent / failed /
   not configured).
3. Work the two tracks on each order independently. Payment:
   awaiting_payment -> paid when the e-transfer lands (cash orders are
   paid on delivery or pickup; a paid order can be refunded, and
   cancelling an unpaid order cancels its payment too). Fulfilment:
   received -> preparing -> ready -> delivered, or picked up when the
   customer collects the order. Either track can be cancelled while the
   order is still open.
4. Pause ordering with one tap when sold out.

## Order statuses — two independent tracks

The old single status (awaiting_payment -> confirmed -> ready ->
delivered/picked_up) is kept only for backward compatibility: the
orders table still has a 'status' column, derived from the two tracks
(paid -> confirmed, ready/delivered/picked_up from fulfilment,
cancelled if either track is cancelled). The real state is
payment_status (awaiting_payment, paid, refunded, cancelled) and
fulfilment_status (received, preparing, ready, delivered, picked_up,
cancelled). The MCP update_order_status tool takes payment_status
and/or fulfilment_status; the old 'status' argument still works and
maps to both tracks (e.g. confirmed = paid + received).

## Vendor sign-in

The Vendor tab is behind a sign-in. A vendor picks their business
from the list, then signs in with a 6-digit PIN (set per vendor,
stored only as a salted SHA-256 hash) or by email: they enter their
email, get a one-time sign-in link (single use, 15 minutes), and the
link opens the Vendor tab signed in. Sessions last 30 days (HttpOnly
Secure cookie). All vendor actions — publishMenu, activateMenu,
pauseOrdering, listOrders, updateOrderStatus, deleteOrder, deleteMenu,
setVendorPin, updateVendorProfile — reject unauthenticated calls with
401; customer actions (browsing the menu, placing an order) stay
public. Prishan can rotate a vendor's PIN with the set_vendor_pin MCP
tool (bearer-token protected) or from the Vendor tab while signed in.

## Vendor profile and ordering link

A signed-in vendor edits their own profile from the Vendor tab
(Profile section): name, tagline, phone, email, e-transfer email,
delivery area/notes and delivery centre, plus a logo (shown on their
ordering page and in the vendors directory). Each vendor's ordering
page has a shareable link: https://food.prishanfernando.com/?vendor=<slug>
— the Profile section shows it with a copy button. The home page
(https://food.prishanfernando.com/) is the vendors directory: every
active vendor with logo, tagline and their current deal (menu label,
packs with prices, order deadline).

## MCP tools

list_vendors, get_menu, place_order, list_orders, update_order_status,
delete_order, publish_menu, pause_ordering, set_vendor_pin,
add_vendor, update_vendor, deactivate_vendor, list_all_orders,
list_audit_log, get_guide (15 tools). The guide is also the resource
food-ordering://guide. Every /mcp request needs
Authorization: Bearer <MCP_TOKEN>.

## Super-admin (Prishan)

Admin is reachable only at https://food.prishanfernando.com/admin —
there is no Admin tab and no footer link. The page is gated by its
own PIN read from the Worker secret ADMIN_PIN (set it in the
Cloudflare dashboard; if unset the page says admin access isn't set
up yet). Admin sessions are separate from vendor sessions and last 30
days. The admin page lists all vendors, adds/edits vendors, sets or
resets vendor PINs, pauses/resumes ordering, deactivates vendors
(keeps their past orders), and shows orders across all vendors with
the same detail view and payment/fulfilment actions. The same
operations are exposed as MCP tools (add_vendor, update_vendor,
set_vendor_pin, pause_ordering, deactivate_vendor, list_all_orders),
all bearer-token protected.

## Audit log

Every admin action is recorded in the audit_logs table (actor,
action, target_type, target_id, details, created_at) — whether done
via MCP (actor "mcp") or the web admin page (actor "admin-web"):
vendor added/edited/deactivated, PIN set/reset, ordering
paused/resumed, admin login. Secrets are never logged. Read the log
from the admin page ("Recent admin activity", newest first) or the
list_audit_log MCP tool.
`;

// ---------- D1 helpers ----------

async function qAll(db, sql, params = []) {
  const r = await db.prepare(sql).bind(...params).all();
  return r.results || [];
}

async function qFirst(db, sql, params = []) {
  return await db.prepare(sql).bind(...params).first();
}

async function qRun(db, sql, params = []) {
  return await db.prepare(sql).bind(...params).run();
}

function errJson(message, status = 400) {
  return new Response(JSON.stringify({ ok: false, error: message }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function okJson(data) {
  return new Response(JSON.stringify({ ok: true, ...data }), {
    headers: { "content-type": "application/json" },
  });
}

function isInt(v) {
  return typeof v === "number" && Number.isInteger(v);
}

function reqStr(v, field, max = 500) {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${field} is required`);
  if (v.trim().length > max) throw new Error(`${field} is too long`);
  return v.trim();
}

function optStr(v, max = 500) {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw new Error("Expected a string");
  if (v.length > max) throw new Error("Text is too long");
  return v.trim();
}

function reqInt(v, field) {
  if (!isInt(v)) throw new Error(`${field} must be an integer`);
  return v;
}

const ORDER_STATUSES = ["awaiting_payment", "confirmed", "ready", "delivered", "picked_up", "cancelled"];

// Allowed status moves. Anything else is rejected. An order can be
// delivered or picked up from confirmed or ready: some vendors hand the
// order over without a separate "ready" step, and pickup ends the order
// just like delivery does.
const ALLOWED_MOVES = {
  awaiting_payment: ["confirmed", "cancelled"],
  confirmed: ["ready", "delivered", "picked_up", "cancelled"],
  ready: ["delivered", "picked_up"],
  delivered: [],
  picked_up: [],
  cancelled: [],
};

// Two independent tracks (2026-12-10). payment_status and
// fulfilment_status are the real state; the old single `status` column
// is kept for backward compatibility and derived from them.
const PAYMENT_STATUSES = ["awaiting_payment", "paid", "refunded", "cancelled"];
const FULFILMENT_STATUSES = ["received", "preparing", "ready", "delivered", "picked_up", "cancelled"];
const PAYMENT_MOVES = {
  awaiting_payment: ["paid", "cancelled"],
  paid: ["refunded"],
  refunded: [],
  cancelled: [],
};
const FULFILMENT_MOVES = {
  received: ["preparing", "cancelled"],
  preparing: ["ready", "cancelled"],
  ready: ["delivered", "picked_up", "cancelled"],
  delivered: [],
  picked_up: [],
  cancelled: [],
};

// Map a legacy single status to both tracks (used when the new
// columns are missing and for the legacy `status` argument).
function legacyToTracks(status) {
  switch (status) {
    case "awaiting_payment": return { payment_status: "awaiting_payment", fulfilment_status: "received" };
    case "confirmed": return { payment_status: "paid", fulfilment_status: "received" };
    case "ready": return { payment_status: "paid", fulfilment_status: "ready" };
    case "delivered": return { payment_status: "paid", fulfilment_status: "delivered" };
    case "picked_up": return { payment_status: "paid", fulfilment_status: "picked_up" };
    case "cancelled": return { payment_status: "cancelled", fulfilment_status: "cancelled" };
    default: throw new Error(`Unknown status: ${status}`);
  }
}

// Derive the legacy single status from the two tracks (best effort,
// for the kept `status` column and old clients).
function deriveLegacyStatus(payment, fulfilment) {
  if (fulfilment === "cancelled" || payment === "cancelled") return "cancelled";
  if (fulfilment === "delivered") return "delivered";
  if (fulfilment === "picked_up") return "picked_up";
  if (fulfilment === "ready") return "ready";
  if (payment === "paid" || payment === "refunded") return "confirmed";
  return "awaiting_payment";
}

function validateTrackMove(track, from, to) {
  if (from === to) return; // idempotent no-op
  const moves = track === "payment" ? PAYMENT_MOVES : FULFILMENT_MOVES;
  if (!(moves[from] || []).includes(to)) {
    throw new Error(`Cannot move ${track} from ${from} to ${to}`);
  }
}

function money(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}

// Delivery zone check (simple and honest): BC Lower Mainland postal codes
// start with V. Anything else is outside the usual area — the vendor
// confirms delivery on the order either way.
function inDeliveryZone(postalCode) {
  const pc = (postalCode || "").replace(/\s+/g, "").toUpperCase();
  if (!pc) return null; // not checked
  return pc.startsWith("V") ? 1 : 0;
}

// ---------- WhatsApp order notifications (official Cloud API) ----------
// Config comes from Worker secrets — never hardcoded, never committed:
//   WHATSAPP_TOKEN           Cloud API access token (permanent token from the Meta app)
//   WHATSAPP_PHONE_NUMBER_ID the sender phone-number id from the Meta app
//   WHATSAPP_TEMPLATE        template name (default "hello_world" — Meta's
//                            built-in test template: no parameters, no approval)
//   WHATSAPP_TEST_RECIPIENT  optional override recipient for testing
// The recipient defaults to the vendor's phone from the vendor record,
// normalized to international format without "+" (a 10-digit North
// American number gets a leading 1, e.g. 778-834-4261 -> 17788344261).
// The send NEVER fails the order: the order is stored first, then the
// notification is attempted best-effort. Missing secrets ->
// "not_configured"; any API error -> "failed" (recorded on the order).

function normalizePhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length === 10) return "1" + digits;
  return digits;
}

// Body parameters for the custom utility template "order_notification":
//   1 order number, 2 pack name + total, 3 customer name + phone + address.
//   Kept simple per the user: order number, customer information and
//   order information only — no confirmation or delivery language
//   (the vendor either delivers or the customer picks up).
// hello_world takes no parameters, so nothing is sent for it.
function whatsappTemplateParams(template, order, packName, total) {
  if (template === "hello_world") return null;
  return [
    { type: "text", text: order.order_number },
    { type: "text", text: `${packName}, ${total}` },
    // Pickup orders have no address — say so, so the template still gets
    // exactly 3 string parameters and the vendor can tell at a glance.
    { type: "text", text: `${order.customer_name}, ${order.customer_phone}, ${order.address || "Pickup"}` },
  ];
}

async function sendWhatsAppOrder(env, vendor, order, packName, total) {
  const token = env.WHATSAPP_TOKEN;
  const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneNumberId) {
    console.log("WhatsApp not configured: WHATSAPP_TOKEN or WHATSAPP_PHONE_NUMBER_ID missing");
    return { status: "not_configured", messageId: null };
  }
  const template = env.WHATSAPP_TEMPLATE || "hello_world";
  const to = normalizePhone(env.WHATSAPP_TEST_RECIPIENT || vendor.phone);
  if (!to) {
    console.log("WhatsApp send failed: no recipient phone");
    return { status: "failed", messageId: null };
  }
  const params = whatsappTemplateParams(template, order, packName, total);
  const body = {
    messaging_product: "whatsapp",
    to,
    type: "template",
    template: { name: template, language: { code: "en_US" } },
  };
  if (params) body.template.components = [{ type: "body", parameters: params }];
  try {
    const r = await fetch(
      `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      },
    );
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = (j && j.error && j.error.message) || `WhatsApp API HTTP ${r.status}`;
      console.log("WhatsApp send failed:", err);
      return { status: "failed", messageId: null };
    }
    const messageId = j && j.messages && j.messages[0] && j.messages[0].id;
    return { status: "sent", messageId: messageId || null };
  } catch (e) {
    const err = e instanceof Error ? e.message : "WhatsApp send failed";
    console.log("WhatsApp send failed:", err);
    return { status: "failed", messageId: null };
  }
}

// ---------- Vendor + admin authentication ----------
// Vendors sign in with a 6-digit PIN (salted SHA-256 hash in
// vendors.pin_hash — the PIN itself is never stored) or a magic link
// emailed via Resend (one-time token, 15 minutes, hash in
// vendor_magic_links). Sessions live in D1 (vendor_sessions /
// admin_sessions): only the SHA-256 hash of the token is stored, the
// token itself rides in an HttpOnly Secure cookie for 30 days.
// The super-admin PIN is a Worker secret (ADMIN_PIN) — never in the
// database or the code. If it is unset, the admin page reports that
// admin access isn't set up yet.
// Auth context passed to actions: { vendor, admin, mcp } where vendor
// is { vendorId, tokenHash } | null, admin is true | null, mcp is
// true | null (MCP bearer = Prishan).

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(nBytes) {
  const a = new Uint8Array(nBytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hashPin(pin) {
  const salt = randomHex(8);
  return salt + "$" + (await sha256Hex(salt + ":" + pin));
}

async function verifyPin(pin, stored) {
  if (!stored || typeof stored !== "string") return false;
  const parts = stored.split("$");
  if (parts.length !== 2) return false;
  return (await sha256Hex(parts[0] + ":" + pin)) === parts[1];
}

function err401(message) {
  const e = new Error(message);
  e.status = 401;
  return e;
}

async function createVendorSession(db, vendorId) {
  const token = randomHex(32);
  const expires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  await qRun(db, "INSERT INTO vendor_sessions (token_hash, vendor_id, expires_at) VALUES (?, ?, ?)",
    [await sha256Hex(token), vendorId, expires]);
  return token;
}

async function createAdminSession(db) {
  const token = randomHex(32);
  const expires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  await qRun(db, "INSERT INTO admin_sessions (token_hash, expires_at) VALUES (?, ?)",
    [await sha256Hex(token), expires]);
  return token;
}

function sessionCookie(name, token) {
  return `${name}=${token}; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000; Path=/`;
}

function clearCookie(name) {
  return `${name}=; HttpOnly; Secure; SameSite=Lax; Max-Age=0; Path=/`;
}

function cookieValue(request, name) {
  const cookie = request.headers.get("cookie") || "";
  const m = cookie.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
  return m ? m[1] : null;
}

async function vendorSessionAuth(request, db) {
  const token = cookieValue(request, "vendor_session");
  if (!token) return null;
  const row = await qFirst(db, "SELECT * FROM vendor_sessions WHERE token_hash = ?",
    [await sha256Hex(token)]);
  if (!row || Date.parse(row.expires_at) <= Date.now()) return null;
  return { vendorId: row.vendor_id, tokenHash: await sha256Hex(token) };
}

async function adminSessionAuth(request, db) {
  const token = cookieValue(request, "admin_session");
  if (!token) return null;
  const hash = await sha256Hex(token);
  const row = await qFirst(db, "SELECT * FROM admin_sessions WHERE token_hash = ?", [hash]);
  if (!row || Date.parse(row.expires_at) <= Date.now()) return null;
  return { tokenHash: hash };
}

// Audit log: every admin action, via MCP or the web admin page.
// actor is "mcp" (MCP bearer) or "admin-web". details is JSON — never
// put secrets (PINs, tokens, magic-link tokens) in it. Best-effort:
// a failed audit write never fails the action itself.
async function auditLog(db, auth, action, targetType, targetId, details) {
  try {
    const actor = auth && auth.mcp ? "mcp" : "admin-web";
    await qRun(
      db,
      "INSERT INTO audit_logs (actor, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?)",
      [actor, action, targetType, targetId == null ? null : targetId,
       details ? JSON.stringify(details) : null],
    );
  } catch (e) {
    console.log("audit log failed:", e instanceof Error ? e.message : "unknown");
  }
}

function auditActor(auth) {
  return auth && auth.mcp ? "mcp" : "admin-web";
}

// Resolve the target vendor from args (slug, order_id or menu_id) and
// check the caller may act for it: Prishan's MCP bearer and the admin
// session may act for any vendor; a vendor session only for its own
// vendor. Throws 401 otherwise.
async function authorizeVendor(db, args, auth) {
  let vendor = null;
  if (args.slug) vendor = await getVendorBySlug(db, args.slug);
  else if (args.order_id !== undefined && args.order_id !== null) {
    const o = await qFirst(db, "SELECT vendor_id FROM orders WHERE id = ?", [args.order_id]);
    if (!o) throw new Error(`Unknown order: ${args.order_id}`);
    vendor = await qFirst(db, "SELECT * FROM vendors WHERE id = ?", [o.vendor_id]);
  } else if (args.menu_id !== undefined && args.menu_id !== null) {
    const m = await qFirst(db, "SELECT vendor_id FROM menus WHERE id = ?", [args.menu_id]);
    if (!m) throw new Error(`Unknown menu: ${args.menu_id}`);
    vendor = await qFirst(db, "SELECT * FROM vendors WHERE id = ?", [m.vendor_id]);
  }
  if (!vendor) throw new Error("Cannot determine vendor");
  if (auth && (auth.mcp || auth.admin)) return vendor;
  if (auth && auth.vendor && auth.vendor.vendorId === vendor.id) return vendor;
  throw err401("Unauthorized: vendor sign-in required");
}

// Admin-only actions (web admin page or MCP bearer). Throws 401 otherwise.
function requireAdmin(auth) {
  if (auth && (auth.mcp || auth.admin)) return;
  throw err401("Unauthorized: admin sign-in required");
}

// Send a magic-link email via Resend. Returns { sent: true } or
// { sent: false, reason }. The Resend API key is a Worker secret
// (RESEND_API_KEY); the sending domain (prishanfernando.com) must be
// verified in Resend or the send fails.
async function sendMagicLinkEmail(env, email, link) {
  const key = env.RESEND_API_KEY;
  if (!key) return { sent: false, reason: "not_configured" };
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "Sri Lankan Food Ordering <noreply@prishanfernando.com>",
        to: [email],
        subject: "Your sign-in link for Sri Lankan Food Ordering",
        html: `<p>Tap the link below to sign in as a vendor. It works once and expires in 15 minutes.</p><p><a href="${link}">${link}</a></p><p>If you did not ask for this, you can ignore this email.</p>`,
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) {
      console.log("Resend send failed: HTTP", r.status);
      return { sent: false, reason: "failed" };
    }
    return { sent: true };
  } catch (e) {
    console.log("Resend send failed:", e instanceof Error ? e.message : "unknown");
    return { sent: false, reason: "failed" };
  }
}

async function getVendorBySlug(db, slug) {
  const vendor = await qFirst(db, "SELECT * FROM vendors WHERE slug = ?", [slug]);
  if (!vendor) throw new Error(`Unknown vendor: ${slug}`);
  return vendor;
}

async function getCurrentMenu(db, vendorId) {
  return await qFirst(
    db,
    "SELECT * FROM menus WHERE vendor_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1",
    [vendorId],
  );
}

function orderNumberFor(vendor, id) {
  const prefix = vendor.slug.replace(/[^a-z]/gi, "").slice(0, 3).toUpperCase() || "ORD";
  return `${prefix}-${1000 + id}`;
}

function rowToOrder(o) {
  const tracks = legacyToTracks(o.status);
  return {
    id: o.id,
    order_number: o.order_number,
    vendor_id: o.vendor_id,
    menu_id: o.menu_id,
    pack_id: o.pack_id,
    pack_name: o.pack_name || null,
    customer_name: o.customer_name,
    customer_phone: o.customer_phone,
    address: o.address,
    postal_code: o.postal_code,
    notes: o.notes,
    delivery_in_zone: o.delivery_in_zone,
    total_cents: o.total_cents,
    status: o.status,
    payment_status: o.payment_status || tracks.payment_status,
    fulfilment_status: o.fulfilment_status || tracks.fulfilment_status,
    is_example: Boolean(o.is_example),
    fulfilment: o.fulfilment || "delivery",
    payment_method: o.payment_method || "etransfer",
    vendor_name: o.vendor_name || null,
    vendor_slug: o.vendor_slug || null,
    whatsapp_status: o.whatsapp_status || "not_configured",
    whatsapp_message_id: o.whatsapp_message_id || null,
    created_at: o.created_at,
  };
}

async function loadOrderDishes(db, orderId) {
  const rows = await qAll(
    db,
    "SELECT dish_name, category FROM order_dishes WHERE order_id = ? ORDER BY id",
    [orderId],
  );
  return rows.map((r) => ({ name: r.dish_name, category: r.category }));
}

// ---------- Actions ----------

async function getVendorPage(db, args, env) {
  const slug = reqStr(args.slug, "slug", 100);
  const vendor = await getVendorBySlug(db, slug);
  if (!vendor.active) throw new Error("This vendor is not taking orders right now");
  const menu = await getCurrentMenu(db, vendor.id);
  let dishes = [];
  let packs = [];
  if (menu) {
    dishes = await qAll(
      db,
      "SELECT id, name, detail, category, is_halal, price_cents, sort_order FROM dishes WHERE menu_id = ? ORDER BY sort_order, id",
      [menu.id],
    );
    packs = await qAll(
      db,
      "SELECT id, name, dish_count, price_cents, freebies FROM packs WHERE menu_id = ? ORDER BY dish_count",
      [menu.id],
    );
  }
  const now = Date.now();
  const orderingOpen = Boolean(
    menu && !vendor.ordering_paused && Date.parse(menu.deadline_at) > now,
  );
  return {
    vendor: {
      id: vendor.id,
      slug: vendor.slug,
      name: vendor.name,
      tagline: vendor.tagline,
      phone: vendor.phone,
      etransfer_email: vendor.etransfer_email,
      etransfer_is_placeholder: vendor.etransfer_email.endsWith("@example.com"),
      delivery_area: vendor.delivery_area,
      delivery_radius_km: vendor.delivery_radius_km,
      delivery_center: vendor.delivery_center,
      logo_b64: vendor.logo_b64 || null,
      ordering_paused: Boolean(vendor.ordering_paused),
    },
    menu: menu
      ? {
          id: menu.id,
          label: menu.label,
          menu_date: menu.menu_date,
          deadline_at: menu.deadline_at,
          status: menu.status,
          image_b64: menu.image_b64 || null,
        }
      : null,
    dishes: dishes.map((d) => ({
      id: d.id,
      name: d.name,
      detail: d.detail,
      category: d.category,
      is_halal: Boolean(d.is_halal),
      price_cents: d.price_cents,
    })),
    packs: packs.map((p) => ({
      id: p.id,
      name: p.name,
      dish_count: p.dish_count,
      price_cents: p.price_cents,
      freebies: p.freebies,
    })),
    ordering_open: orderingOpen,
    server_now: new Date(now).toISOString(),
    // Feature flags for the login UI (public, low sensitivity).
    email_signin_available: Boolean(env && env.RESEND_API_KEY),
    admin_setup: Boolean(env && env.ADMIN_PIN),
  };
}

async function listVendors(db, args) {
  const includeInactive = args && args.include_inactive === true;
  const rows = includeInactive
    ? await qAll(db, "SELECT * FROM vendors ORDER BY id")
    : await qAll(db, "SELECT * FROM vendors WHERE active = 1 ORDER BY id");
  return {
    vendors: rows.map((v) => ({
      id: v.id,
      slug: v.slug,
      name: v.name,
      tagline: v.tagline,
      phone: v.phone,
      logo_b64: v.logo_b64 || null,
      has_email: Boolean(v.email),
      delivery_area: v.delivery_area,
      ordering_paused: Boolean(v.ordering_paused),
      active: Boolean(v.active),
    })),
  };
}

// Vendors directory (the home page): every active vendor with logo,
// tagline and their CURRENT deal — active menu label, packs with
// prices, deadline and whether ordering is open. Public.
async function getDirectory(db, args, env) {
  const rows = await qAll(db, "SELECT * FROM vendors WHERE active = 1 ORDER BY id");
  const now = Date.now();
  const vendors = [];
  for (const v of rows) {
    const menu = await getCurrentMenu(db, v.id);
    let packs = [];
    if (menu) {
      packs = await qAll(
        db,
        "SELECT id, name, dish_count, price_cents, freebies FROM packs WHERE menu_id = ? ORDER BY dish_count",
        [menu.id],
      );
    }
    vendors.push({
      id: v.id,
      slug: v.slug,
      name: v.name,
      tagline: v.tagline,
      phone: v.phone,
      logo_b64: v.logo_b64 || null,
      has_email: Boolean(v.email),
      delivery_area: v.delivery_area,
      ordering_paused: Boolean(v.ordering_paused),
      menu: menu
        ? {
            id: menu.id,
            label: menu.label,
            menu_date: menu.menu_date,
            deadline_at: menu.deadline_at,
            ordering_open: Boolean(!v.ordering_paused && Date.parse(menu.deadline_at) > now),
            packs: packs.map((p) => ({
              id: p.id,
              name: p.name,
              dish_count: p.dish_count,
              price_cents: p.price_cents,
              freebies: p.freebies,
            })),
          }
        : null,
    });
  }
  return {
    vendors,
    server_now: new Date(now).toISOString(),
    // Feature flags for the login UI (public, low sensitivity).
    email_signin_available: Boolean(env && env.RESEND_API_KEY),
    admin_setup: Boolean(env && env.ADMIN_PIN),
  };
}

async function placeOrder(db, args, env) {
  const slug = reqStr(args.slug, "slug", 100);
  const vendor = await getVendorBySlug(db, slug);
  if (!vendor.active) throw new Error("This vendor is not taking orders right now");
  const menuId = reqInt(args.menu_id, "menu_id");
  const packId = reqInt(args.pack_id, "pack_id");
  const dishIds = args.dish_ids;
  const extraIds = Array.isArray(args.extra_ids) ? args.extra_ids : [];
  if (!Array.isArray(dishIds) || dishIds.length === 0) {
    throw new Error("dish_ids must be a non-empty list");
  }
  if (dishIds.some((d) => !isInt(d)) || extraIds.some((d) => !isInt(d))) {
    throw new Error("dish_ids and extra_ids must be lists of integers");
  }
  const fulfilment = args.fulfilment === undefined || args.fulfilment === null ? "delivery" : reqStr(args.fulfilment, "fulfilment", 20);
  if (!["delivery", "pickup"].includes(fulfilment)) throw new Error("fulfilment must be delivery or pickup");
  const paymentMethod = args.payment_method === undefined || args.payment_method === null ? "etransfer" : reqStr(args.payment_method, "payment_method", 20);
  if (!["etransfer", "cash"].includes(paymentMethod)) throw new Error("payment_method must be etransfer or cash");
  const customerName = reqStr(args.customer_name, "customer_name", 200);
  const customerPhone = reqStr(args.customer_phone, "customer_phone", 50);
  // Pickup orders have no delivery address — the customer collects the
  // order from the vendor. Delivery orders still require one.
  const address = fulfilment === "pickup" ? optStr(args.address, 500) : reqStr(args.address, "address", 500);
  const postalCode = optStr(args.postal_code, 20);
  const notes = optStr(args.notes, 1000);

  const menu = await qFirst(
    db,
    "SELECT * FROM menus WHERE id = ? AND vendor_id = ? AND status = 'active'",
    [menuId, vendor.id],
  );
  if (!menu) throw new Error("That menu is not available");
  if (Date.parse(menu.deadline_at) <= Date.now()) {
    throw new Error("Ordering is closed for this week — the deadline has passed");
  }
  if (vendor.ordering_paused) {
    throw new Error("Ordering is paused for this vendor right now");
  }
  const pack = await qFirst(
    db,
    "SELECT * FROM packs WHERE id = ? AND menu_id = ?",
    [packId, menu.id],
  );
  if (!pack) throw new Error("Unknown pack for this menu");
  if (new Set(dishIds).size !== dishIds.length) {
    throw new Error("Pick each dish only once");
  }
  if (dishIds.length !== pack.dish_count) {
    throw new Error(
      `The ${pack.name} includes exactly ${pack.dish_count} dishes — you picked ${dishIds.length}`,
    );
  }
  const placeholders = dishIds.map(() => "?").join(",");
  const dishes = await qAll(
    db,
    `SELECT id, name, category FROM dishes WHERE id IN (${placeholders}) AND menu_id = ?`,
    [...dishIds, menu.id],
  );
  if (dishes.length !== dishIds.length) throw new Error("One of the dishes is not on this menu");
  if (dishes.some((d) => d.category !== "curry")) {
    throw new Error("Pack dishes must be curries — extras are ordered separately");
  }
  let extras = [];
  if (extraIds.length > 0) {
    const eph = extraIds.map(() => "?").join(",");
    extras = await qAll(
      db,
      `SELECT id, name, category FROM dishes WHERE id IN (${eph}) AND menu_id = ?`,
      [...extraIds, menu.id],
    );
    if (extras.length !== extraIds.length) throw new Error("One of the extras is not on this menu");
    if (extras.some((d) => d.category !== "extra")) {
      throw new Error("Extras must come from the extras list");
    }
  }

  // The postal-code check only applies to delivery; pickup customers
  // come to the vendor, so they are always "in zone".
  const zone = fulfilment === "pickup" ? 1 : inDeliveryZone(postalCode);
  const totalCents = pack.price_cents; // extras are price on request
  const info = await qRun(
    db,
    `INSERT INTO orders
       (order_number, vendor_id, menu_id, pack_id, customer_name, customer_phone,
        address, postal_code, notes, delivery_in_zone, total_cents, status,
        payment_status, fulfilment_status,
        fulfilment, payment_method)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_payment', 'awaiting_payment', 'received', ?, ?)`,
    [
      "TMP",
      vendor.id,
      menu.id,
      pack.id,
      customerName,
      customerPhone,
      address,
      postalCode,
      notes,
      zone === null ? 1 : zone,
      totalCents,
      fulfilment,
      paymentMethod,
    ],
  );
  const orderId = info.meta.last_row_id;
  const orderNumber = orderNumberFor(vendor, orderId);
  await qRun(db, "UPDATE orders SET order_number = ? WHERE id = ?", [orderNumber, orderId]);
  for (const d of dishes) {
    await qRun(
      db,
      "INSERT INTO order_dishes (order_id, dish_id, dish_name, category) VALUES (?, ?, ?, 'curry')",
      [orderId, d.id, d.name],
    );
  }
  for (const d of extras) {
    await qRun(
      db,
      "INSERT INTO order_dishes (order_id, dish_id, dish_name, category) VALUES (?, ?, ?, 'extra')",
      [orderId, d.id, d.name],
    );
  }
  const orderOut = {
    id: orderId,
    order_number: orderNumber,
    vendor_id: vendor.id,
    menu_id: menu.id,
    pack_id: pack.id,
    pack_name: pack.name,
    customer_name: customerName,
    customer_phone: customerPhone,
    address,
    postal_code: postalCode,
    notes,
    delivery_in_zone: zone === null ? 1 : zone,
    total_cents: totalCents,
    status: "awaiting_payment",
    payment_status: "awaiting_payment",
    fulfilment_status: "received",
    fulfilment,
    payment_method: paymentMethod,
    dishes: [
      ...dishes.map((d) => ({ name: d.name, category: "curry" })),
      ...extras.map((d) => ({ name: d.name, category: "extra" })),
    ],
  };
  // WhatsApp notification — best-effort, never fails the order. The order
  // is already stored above; a missing config or an API error is recorded
  // on the order and the Vendor tab shows it.
  let wa = { status: "not_configured", messageId: null };
  try {
    wa = await sendWhatsAppOrder(env || {}, vendor, orderOut, pack.name, money(totalCents));
  } catch (e) {
    console.log("WhatsApp send failed:", e instanceof Error ? e.message : "unknown error");
    wa = { status: "failed", messageId: null };
  }
  await qRun(
    db,
    "UPDATE orders SET whatsapp_status = ?, whatsapp_message_id = ? WHERE id = ?",
    [wa.status, wa.messageId, orderId],
  );
  orderOut.whatsapp_status = wa.status;
  orderOut.whatsapp_message_id = wa.messageId;
  return {
    order: orderOut,
    etransfer_email: vendor.etransfer_email,
    etransfer_is_placeholder: vendor.etransfer_email.endsWith("@example.com"),
    payment_note:
      "Send the e-transfer to the email above with the order number in the message. The vendor confirms your order once the transfer arrives.",
  };
}

async function listOrders(db, args, env, auth) {
  const vendor = await authorizeVendor(db, args, auth);
  const status = args.status === undefined || args.status === null ? null : reqStr(args.status, "status", 50);
  if (status !== null && !ORDER_STATUSES.includes(status)) {
    throw new Error(`Unknown status: ${status}`);
  }
  const payment = args.payment_status === undefined || args.payment_status === null ? null : reqStr(args.payment_status, "payment_status", 50);
  if (payment !== null && !PAYMENT_STATUSES.includes(payment)) {
    throw new Error(`Unknown payment_status: ${payment}`);
  }
  const fulfil = args.fulfilment_status === undefined || args.fulfilment_status === null ? null : reqStr(args.fulfilment_status, "fulfilment_status", 50);
  if (fulfil !== null && !FULFILMENT_STATUSES.includes(fulfil)) {
    throw new Error(`Unknown fulfilment_status: ${fulfil}`);
  }
  const conds = ["o.vendor_id = ?"];
  const params = [vendor.id];
  if (status !== null) { conds.push("o.status = ?"); params.push(status); }
  if (payment !== null) { conds.push("o.payment_status = ?"); params.push(payment); }
  if (fulfil !== null) { conds.push("o.fulfilment_status = ?"); params.push(fulfil); }
  const rows = await qAll(
    db,
    `SELECT o.*, p.name AS pack_name, v.name AS vendor_name, v.slug AS vendor_slug FROM orders o
     JOIN packs p ON p.id = o.pack_id
     JOIN vendors v ON v.id = o.vendor_id
     WHERE ${conds.join(" AND ")} ORDER BY o.id DESC`,
    params,
  );
  const orders = [];
  for (const r of rows) {
    const o = rowToOrder(r);
    o.dishes = await loadOrderDishes(db, r.id);
    orders.push(o);
  }
  return { vendor: { id: vendor.id, slug: vendor.slug, name: vendor.name }, orders };
}

async function updateOrderStatus(db, args, env, auth) {
  const vendor = await authorizeVendor(db, args, auth);
  const orderId = reqInt(args.order_id, "order_id");
  const order = await qFirst(db, "SELECT * FROM orders WHERE id = ?", [orderId]);
  if (!order) throw new Error(`Unknown order: ${orderId}`);
  if (order.vendor_id !== vendor.id) throw err401("Unauthorized: vendor sign-in required");
  const cur = legacyToTracks(order.status);
  let newPayment = order.payment_status || cur.payment_status;
  let newFulfil = order.fulfilment_status || cur.fulfilment_status;
  let changed = false;
  // Legacy single status (old MCP clients and old app versions): map
  // to both tracks. Validated against the OLD machine, so old clients
  // keep exactly their old behaviour (e.g. confirmed -> delivered
  // without a separate ready step). A paid order cancelled this way
  // becomes refunded — the money goes back.
  if (args.status !== undefined && args.status !== null) {
    const legacy = reqStr(args.status, "status", 50);
    if (!ORDER_STATUSES.includes(legacy)) throw new Error(`Unknown status: ${legacy}`);
    const allowed = ALLOWED_MOVES[order.status] || [];
    if (!allowed.includes(legacy)) {
      throw new Error(`Cannot move an order from ${order.status} to ${legacy}`);
    }
    const t = legacyToTracks(legacy);
    newPayment = legacy === "cancelled" && newPayment === "paid" ? "refunded" : t.payment_status;
    newFulfil = t.fulfilment_status;
    changed = true;
  }
  if (args.payment_status !== undefined && args.payment_status !== null) {
    const p = reqStr(args.payment_status, "payment_status", 50);
    if (!PAYMENT_STATUSES.includes(p)) throw new Error(`Unknown payment_status: ${p}`);
    validateTrackMove("payment", newPayment, p);
    newPayment = p;
    changed = true;
  }
  if (args.fulfilment_status !== undefined && args.fulfilment_status !== null) {
    const f = reqStr(args.fulfilment_status, "fulfilment_status", 50);
    if (!FULFILMENT_STATUSES.includes(f)) throw new Error(`Unknown fulfilment_status: ${f}`);
    validateTrackMove("fulfilment", newFulfil, f);
    newFulfil = f;
    changed = true;
  }
  if (!changed) throw new Error("Nothing to update — give payment_status, fulfilment_status, or the legacy status");
  // Cancelling the order also cancels an unpaid payment (nothing was
  // taken yet). A paid order stays paid until it is refunded.
  if (newFulfil === "cancelled" && newPayment === "awaiting_payment") newPayment = "cancelled";
  const legacy = deriveLegacyStatus(newPayment, newFulfil);
  await qRun(db, "UPDATE orders SET payment_status = ?, fulfilment_status = ?, status = ? WHERE id = ?", [newPayment, newFulfil, legacy, orderId]);
  const updated = await qFirst(
    db,
    "SELECT o.*, p.name AS pack_name, v.name AS vendor_name, v.slug AS vendor_slug FROM orders o JOIN packs p ON p.id = o.pack_id JOIN vendors v ON v.id = o.vendor_id WHERE o.id = ?",
    [orderId],
  );
  const o = rowToOrder(updated);
  o.dishes = await loadOrderDishes(db, orderId);
  return { order: o };
}

async function deleteOrder(db, args, env, auth) {
  await authorizeVendor(db, args, auth);
  const orderId = reqInt(args.order_id, "order_id");
  await qRun(db, "DELETE FROM order_dishes WHERE order_id = ?", [orderId]);
  const info = await qRun(db, "DELETE FROM orders WHERE id = ?", [orderId]);
  if ((info.meta.changes || 0) === 0) throw new Error(`Unknown order: ${orderId}`);
  return { deleted: orderId };
}

async function deleteMenu(db, args, env, auth) {
  await authorizeVendor(db, args, auth);
  const menuId = reqInt(args.menu_id, "menu_id");
  const menu = await qFirst(db, "SELECT * FROM menus WHERE id = ?", [menuId]);
  if (!menu) throw new Error(`Unknown menu: ${menuId}`);
  const count = await qFirst(db, "SELECT COUNT(*) AS n FROM orders WHERE menu_id = ?", [menuId]);
  if (count.n > 0) throw new Error("Cannot delete a menu that has orders — archive it instead");
  await qRun(db, "DELETE FROM order_dishes WHERE order_id IN (SELECT id FROM orders WHERE menu_id = ?)", [menuId]);
  await qRun(db, "DELETE FROM dishes WHERE menu_id = ?", [menuId]);
  await qRun(db, "DELETE FROM packs WHERE menu_id = ?", [menuId]);
  await qRun(db, "DELETE FROM menus WHERE id = ?", [menuId]);
  return { deleted: menuId };
}

async function activateMenu(db, args, env, auth) {
  await authorizeVendor(db, args, auth);
  const menuId = reqInt(args.menu_id, "menu_id");
  const menu = await qFirst(db, "SELECT * FROM menus WHERE id = ?", [menuId]);
  if (!menu) throw new Error(`Unknown menu: ${menuId}`);
  // The activated menu becomes the current one; other active menus are archived.
  await qRun(db, "UPDATE menus SET status = 'archived' WHERE vendor_id = ? AND status = 'active'", [menu.vendor_id]);
  await qRun(db, "UPDATE menus SET status = 'active' WHERE id = ?", [menuId]);
  return { menu_id: menuId, label: menu.label, menu_date: menu.menu_date, status: "active" };
}

async function publishMenu(db, args, env, auth) {
  const slug = reqStr(args.slug, "slug", 100);
  const vendor = await authorizeVendor(db, args, auth);
  const label = reqStr(args.label, "label", 200);
  const menuDate = reqStr(args.menu_date, "menu_date", 20);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(menuDate)) throw new Error("menu_date must be YYYY-MM-DD");
  const deadlineAt = reqStr(args.deadline_at, "deadline_at", 50);
  if (Number.isNaN(Date.parse(deadlineAt))) throw new Error("deadline_at must be a date/time");
  const dishes = args.dishes;
  const packs = args.packs;
  if (!Array.isArray(dishes) || dishes.length === 0) {
    throw new Error("dishes must be a non-empty list");
  }
  if (!Array.isArray(packs) || packs.length === 0) {
    throw new Error("packs must be a non-empty list");
  }
  for (const d of dishes) {
    reqStr(d.name, "dish name", 200);
    if (d.category !== undefined && !["curry", "extra"].includes(d.category)) {
      throw new Error("dish category must be curry or extra");
    }
  }
  for (const p of packs) {
    reqStr(p.name, "pack name", 200);
    if (!isInt(p.dish_count) || p.dish_count < 1) throw new Error("pack dish_count must be a positive integer");
    if (!isInt(p.price_cents) || p.price_cents < 0) throw new Error("pack price_cents must be a non-negative integer");
  }
  // Optional flyer photo for the week (data:image/... URL, downscaled
  // client-side to ~800px JPEG before sending). Shown as the hero on the
  // customer page instead of the default flyer.
  const imageB64 = args.image_b64 === undefined || args.image_b64 === null ? null : args.image_b64;
  if (imageB64 !== null) {
    if (typeof imageB64 !== "string" || !imageB64.startsWith("data:image/")) {
      throw new Error("image_b64 must be a data:image/... URL");
    }
    if (imageB64.length > 600000) throw new Error("flyer image is too large — try a smaller photo");
  }
  // The new menu becomes the current one; older active menus are archived.
  await qRun(db, "UPDATE menus SET status = 'archived' WHERE vendor_id = ? AND status = 'active'", [vendor.id]);
  const info = await qRun(
    db,
    "INSERT INTO menus (vendor_id, label, menu_date, deadline_at, status, image_b64) VALUES (?, ?, ?, ?, 'active', ?)",
    [vendor.id, label, menuDate, deadlineAt, imageB64],
  );
  const menuId = info.meta.last_row_id;
  let sort = 0;
  for (const d of dishes) {
    sort += 1;
    await qRun(
      db,
      "INSERT INTO dishes (menu_id, name, detail, category, is_halal, price_cents, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [
        menuId,
        d.name.trim(),
        optStr(d.detail, 300),
        d.category || "curry",
        d.is_halal ? 1 : 0,
        isInt(d.price_cents) ? d.price_cents : null,
        sort,
      ],
    );
  }
  for (const p of packs) {
    await qRun(
      db,
      "INSERT INTO packs (menu_id, name, dish_count, price_cents, freebies) VALUES (?, ?, ?, ?, ?)",
      [menuId, p.name.trim(), p.dish_count, p.price_cents, optStr(p.freebies, 300)],
    );
  }
  return { menu_id: menuId, label, menu_date: menuDate, deadline_at: deadlineAt };
}

async function setOrderingPaused(db, args, env, auth) {
  const slug = reqStr(args.slug, "slug", 100);
  const vendor = await authorizeVendor(db, args, auth);
  const paused = args.paused;
  if (typeof paused !== "boolean") throw new Error("paused must be true or false");
  await qRun(db, "UPDATE vendors SET ordering_paused = ? WHERE id = ?", [paused ? 1 : 0, vendor.id]);
  // Pausing/resuming by Prishan (MCP) or from the admin page is an admin
  // action — audit it. A vendor pausing their own ordering is not.
  if (auth && (auth.mcp || auth.admin)) {
    await auditLog(db, auth, paused ? "ordering_paused" : "ordering_resumed", "vendor", vendor.id, { slug: vendor.slug });
  }
  return { slug: vendor.slug, ordering_paused: paused };
}

// ---------- Vendor sign-in actions (public endpoints) ----------

function jsonResponse(data, cookie) {
  const headers = { "content-type": "application/json" };
  if (cookie) headers["set-cookie"] = cookie;
  return new Response(JSON.stringify({ ok: true, ...data }), { headers });
}

async function loginWithPin(db, args, env) {
  const slug = reqStr(args.slug, "slug", 100);
  const pin = reqStr(args.pin, "pin", 20);
  const vendor = await getVendorBySlug(db, slug);
  if (!vendor.active) throw err401("This vendor account is deactivated");
  if (!vendor.pin_hash || !(await verifyPin(pin, vendor.pin_hash))) {
    throw err401("That PIN is not correct");
  }
  const token = await createVendorSession(db, vendor.id);
  return jsonResponse(
    { vendor: { id: vendor.id, slug: vendor.slug, name: vendor.name } },
    sessionCookie("vendor_session", token),
  );
}

async function requestMagicLink(db, args, env) {
  const email = reqStr(args.email, "email", 200).toLowerCase();
  // Always the same reply — never reveal whether the email is registered.
  const generic =
    "If that email is registered, a sign-in link is on its way — it works once and expires in 15 minutes.";
  const vendor = await qFirst(db, "SELECT * FROM vendors WHERE LOWER(email) = ?", [email]);
  if (!vendor || !vendor.active || !env.RESEND_API_KEY) return { message: generic };
  const token = randomHex(32);
  const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  await qRun(db, "INSERT INTO vendor_magic_links (token_hash, vendor_id, expires_at) VALUES (?, ?, ?)",
    [await sha256Hex(token), vendor.id, expires]);
  const link = `https://food.prishanfernando.com/?token=${token}`;
  await sendMagicLinkEmail(env, vendor.email, link);
  return { message: generic };
}

async function verifyMagicLink(db, args, env) {
  const token = reqStr(args.token, "token", 200);
  const row = await qFirst(db, "SELECT * FROM vendor_magic_links WHERE token_hash = ?",
    [await sha256Hex(token)]);
  if (!row || row.used_at || Date.parse(row.expires_at) <= Date.now()) {
    throw err401("That sign-in link is invalid or expired");
  }
  await qRun(db, "UPDATE vendor_magic_links SET used_at = datetime('now') WHERE id = ?", [row.id]);
  const vendor = await qFirst(db, "SELECT * FROM vendors WHERE id = ?", [row.vendor_id]);
  if (!vendor || !vendor.active) throw err401("This vendor account is deactivated");
  const sessionToken = await createVendorSession(db, vendor.id);
  return jsonResponse(
    { vendor: { id: vendor.id, slug: vendor.slug, name: vendor.name } },
    sessionCookie("vendor_session", sessionToken),
  );
}

async function logout(db, args, env, auth) {
  if (auth && auth.vendor) {
    await qRun(db, "DELETE FROM vendor_sessions WHERE token_hash = ?", [auth.vendor.tokenHash]);
  }
  return new Response(JSON.stringify({ ok: true }), {
    headers: { "content-type": "application/json", "set-cookie": clearCookie("vendor_session") },
  });
}

async function setVendorPin(db, args, env, auth) {
  const slug = reqStr(args.slug, "slug", 100);
  const pin = reqStr(args.pin, "pin", 20);
  if (!/^\d{6}$/.test(pin)) throw new Error("PIN must be 6 digits");
  const vendor = await authorizeVendor(db, args, auth);
  await qRun(db, "UPDATE vendors SET pin_hash = ? WHERE id = ?", [await hashPin(pin), vendor.id]);
  // A PIN set by Prishan (MCP) or from the admin page is an admin action.
  if (auth && (auth.mcp || auth.admin)) {
    await auditLog(db, auth, "vendor_pin_set", "vendor", vendor.id, { slug: vendor.slug });
  }
  return { slug: vendor.slug, pin_set: true };
}

// Who is signed in right now (vendor session cookie)? Returns the
// vendor or null — the Vendor tab uses this to skip the login picker
// when a session is already valid. Public endpoint, no slug needed.
async function whoAmI(db, args, env, auth) {
  if (!auth || !auth.vendor) return { vendor: null };
  const v = await qFirst(db, "SELECT * FROM vendors WHERE id = ?", [auth.vendor.vendorId]);
  if (!v) return { vendor: null };
  return { vendor: { id: v.id, slug: v.slug, name: v.name } };
}

// The signed-in vendor's own record (for the Profile section).
async function getMyVendor(db, args, env, auth) {
  const vendor = await authorizeVendor(db, args, auth);
  return { vendor: vendorPublic(vendor) };
}

// A vendor edits their own profile: name, tagline, phone, email,
// e-transfer email, delivery area/centre/radius, and optionally a
// logo (data:image/... URL, downscaled client-side to ~400px). A
// vendor session can only edit its own vendor; MCP/admin can edit any.
async function updateVendorProfile(db, args, env, auth) {
  const vendor = await authorizeVendor(db, args, auth);
  const sets = [];
  const params = [];
  const changed = [];
  const strField = (field, max) => {
    if (args[field] === undefined || args[field] === null) return;
    sets.push(`${field} = ?`);
    params.push(optStr(args[field], max));
    changed.push(field);
  };
  if (args.name !== undefined && args.name !== null) {
    sets.push("name = ?");
    params.push(reqStr(args.name, "name", 200));
    changed.push("name");
  }
  strField("tagline", 500);
  strField("phone", 50);
  if (args.email !== undefined && args.email !== null) {
    const email = optStr(args.email, 200);
    if (email && !email.includes("@")) throw new Error("email must contain @");
    sets.push("email = ?");
    params.push(email);
    changed.push("email");
  }
  strField("etransfer_email", 200);
  strField("delivery_area", 500);
  strField("delivery_center", 200);
  if (args.delivery_radius_km !== undefined && args.delivery_radius_km !== null) {
    sets.push("delivery_radius_km = ?");
    params.push(reqInt(args.delivery_radius_km, "delivery_radius_km"));
    changed.push("delivery_radius_km");
  }
  if (args.logo_b64 !== undefined && args.logo_b64 !== null) {
    const logo = optStr(args.logo_b64, 300000);
    if (logo && (!logo.startsWith("data:image/") || logo.length > 200000)) {
      throw new Error("logo_b64 must be a data:image/... URL under 200000 characters");
    }
    sets.push("logo_b64 = ?");
    params.push(logo);
    changed.push("logo_b64");
  }
  if (!sets.length) throw new Error("Nothing to update");
  params.push(vendor.id);
  await qRun(db, `UPDATE vendors SET ${sets.join(", ")} WHERE id = ?`, params);
  const updated = await qFirst(db, "SELECT * FROM vendors WHERE id = ?", [vendor.id]);
  return { vendor: vendorPublic(updated) };
}

// ---------- Super-admin actions ----------

async function adminLogin(db, args, env) {
  if (!env.ADMIN_PIN) {
    throw new Error("Admin access isn't set up yet — set the ADMIN_PIN secret first");
  }
  const pin = reqStr(args.pin, "pin", 100);
  if (pin !== env.ADMIN_PIN) throw err401("That PIN is not correct");
  const token = await createAdminSession(db);
  await auditLog(db, { admin: true }, "admin_login", "admin", null, {});
  return jsonResponse({ admin: true }, sessionCookie("admin_session", token));
}

async function adminLogout(db, args, env, auth) {
  if (auth && auth.admin) {
    await qRun(db, "DELETE FROM admin_sessions WHERE token_hash = ?", [auth.admin.tokenHash]);
  }
  return new Response(JSON.stringify({ ok: true }), {
    headers: { "content-type": "application/json", "set-cookie": clearCookie("admin_session") },
  });
}

function vendorPublic(v) {
  return {
    id: v.id,
    slug: v.slug,
    name: v.name,
    tagline: v.tagline,
    phone: v.phone,
    email: v.email || null,
    etransfer_email: v.etransfer_email,
    delivery_area: v.delivery_area,
    delivery_radius_km: v.delivery_radius_km,
    delivery_center: v.delivery_center,
    logo_b64: v.logo_b64 || null,
    ordering_paused: Boolean(v.ordering_paused),
    active: Boolean(v.active),
    has_pin: Boolean(v.pin_hash),
    created_at: v.created_at,
  };
}

async function adminListVendors(db, args, env, auth) {
  requireAdmin(auth);
  const rows = await qAll(db, "SELECT * FROM vendors ORDER BY id");
  return { vendors: rows.map(vendorPublic) };
}

function validateSlug(slug) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    throw new Error("slug must be lowercase letters, numbers and hyphens (e.g. grandma-menu)");
  }
  return slug;
}

async function adminAddVendor(db, args, env, auth) {
  requireAdmin(auth);
  const name = reqStr(args.name, "name", 200);
  const slug = validateSlug(reqStr(args.slug, "slug", 100));
  const existing = await qFirst(db, "SELECT id FROM vendors WHERE slug = ?", [slug]);
  if (existing) throw new Error(`A vendor with slug "${slug}" already exists`);
  const email = args.email === undefined || args.email === null ? "" : optStr(args.email, 200);
  if (email && !email.includes("@")) throw new Error("email must contain @");
  const info = await qRun(
    db,
    `INSERT INTO vendors
       (slug, name, tagline, phone, email, etransfer_email, delivery_area,
        delivery_radius_km, delivery_center, ordering_paused, active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1)`,
    [
      slug, name,
      optStr(args.tagline, 500),
      optStr(args.phone, 50),
      email,
      optStr(args.etransfer_email, 200),
      optStr(args.delivery_area, 500),
      args.delivery_radius_km === undefined || args.delivery_radius_km === null ? null : reqInt(args.delivery_radius_km, "delivery_radius_km"),
      optStr(args.delivery_center, 200),
    ],
  );
  const vendor = await qFirst(db, "SELECT * FROM vendors WHERE id = ?", [info.meta.last_row_id]);
  await auditLog(db, auth, "vendor_added", "vendor", vendor.id, { slug, name });
  return { vendor: vendorPublic(vendor) };
}

async function adminUpdateVendor(db, args, env, auth) {
  requireAdmin(auth);
  let vendorId;
  if (args.vendor_id !== undefined && args.vendor_id !== null) {
    vendorId = reqInt(args.vendor_id, "vendor_id");
  } else if (args.vendor_slug !== undefined && args.vendor_slug !== null) {
    const bySlug = await qFirst(db, "SELECT id FROM vendors WHERE slug = ?", [reqStr(args.vendor_slug, "vendor_slug", 100)]);
    if (!bySlug) throw new Error(`Unknown vendor: ${args.vendor_slug}`);
    vendorId = bySlug.id;
  } else {
    throw new Error("vendor_id or vendor_slug is required");
  }
  const vendor = await qFirst(db, "SELECT * FROM vendors WHERE id = ?", [vendorId]);
  if (!vendor) throw new Error(`Unknown vendor: ${vendorId}`);
  const sets = [];
  const params = [];
  const changed = [];
  const strField = (field, max) => {
    if (args[field] === undefined || args[field] === null) return;
    sets.push(`${field} = ?`);
    params.push(optStr(args[field], max));
    changed.push(field);
  };
  if (args.name !== undefined && args.name !== null) {
    sets.push("name = ?");
    params.push(reqStr(args.name, "name", 200));
    changed.push("name");
  }
  if (args.slug !== undefined && args.slug !== null) {
    const slug = validateSlug(reqStr(args.slug, "slug", 100));
    const clash = await qFirst(db, "SELECT id FROM vendors WHERE slug = ? AND id != ?", [slug, vendorId]);
    if (clash) throw new Error(`A vendor with slug "${slug}" already exists`);
    sets.push("slug = ?");
    params.push(slug);
    changed.push("slug");
  }
  strField("tagline", 500);
  strField("phone", 50);
  if (args.email !== undefined && args.email !== null) {
    const email = optStr(args.email, 200);
    if (email && !email.includes("@")) throw new Error("email must contain @");
    sets.push("email = ?");
    params.push(email);
    changed.push("email");
  }
  strField("etransfer_email", 200);
  strField("delivery_area", 500);
  strField("delivery_center", 200);
  if (args.logo_b64 !== undefined && args.logo_b64 !== null) {
    const logo = optStr(args.logo_b64, 300000);
    if (logo && (!logo.startsWith("data:image/") || logo.length > 200000)) {
      throw new Error("logo_b64 must be a data:image/... URL under 200000 characters");
    }
    sets.push("logo_b64 = ?");
    params.push(logo);
    changed.push("logo_b64");
  }
  if (args.delivery_radius_km !== undefined && args.delivery_radius_km !== null) {
    sets.push("delivery_radius_km = ?");
    params.push(reqInt(args.delivery_radius_km, "delivery_radius_km"));
    changed.push("delivery_radius_km");
  }
  if (args.ordering_paused !== undefined && args.ordering_paused !== null) {
    if (typeof args.ordering_paused !== "boolean") throw new Error("ordering_paused must be true or false");
    sets.push("ordering_paused = ?");
    params.push(args.ordering_paused ? 1 : 0);
    changed.push("ordering_paused");
  }
  if (args.active !== undefined && args.active !== null) {
    if (typeof args.active !== "boolean") throw new Error("active must be true or false");
    sets.push("active = ?");
    params.push(args.active ? 1 : 0);
    changed.push("active");
  }
  if (!sets.length) throw new Error("Nothing to update");
  params.push(vendorId);
  await qRun(db, `UPDATE vendors SET ${sets.join(", ")} WHERE id = ?`, params);
  const updated = await qFirst(db, "SELECT * FROM vendors WHERE id = ?", [vendorId]);
  await auditLog(db, auth, "vendor_updated", "vendor", vendorId, { slug: updated.slug, fields: changed });
  return { vendor: vendorPublic(updated) };
}

async function adminSetVendorActive(db, args, env, auth) {
  requireAdmin(auth);
  let vendorId;
  if (args.vendor_id !== undefined && args.vendor_id !== null) {
    vendorId = reqInt(args.vendor_id, "vendor_id");
  } else if (args.vendor_slug !== undefined && args.vendor_slug !== null) {
    const bySlug = await qFirst(db, "SELECT id FROM vendors WHERE slug = ?", [reqStr(args.vendor_slug, "vendor_slug", 100)]);
    if (!bySlug) throw new Error(`Unknown vendor: ${args.vendor_slug}`);
    vendorId = bySlug.id;
  } else {
    throw new Error("vendor_id or vendor_slug is required");
  }
  const active = args.active;
  if (typeof active !== "boolean") throw new Error("active must be true or false");
  const vendor = await qFirst(db, "SELECT * FROM vendors WHERE id = ?", [vendorId]);
  if (!vendor) throw new Error(`Unknown vendor: ${vendorId}`);
  await qRun(db, "UPDATE vendors SET active = ? WHERE id = ?", [active ? 1 : 0, vendorId]);
  await auditLog(db, auth, active ? "vendor_reactivated" : "vendor_deactivated", "vendor", vendorId, { slug: vendor.slug });
  return { vendor: vendorPublic({ ...vendor, active: active ? 1 : 0 }) };
}

async function adminListOrders(db, args, env, auth) {
  requireAdmin(auth);
  const status = args.status === undefined || args.status === null ? null : reqStr(args.status, "status", 50);
  if (status !== null && !ORDER_STATUSES.includes(status)) {
    throw new Error(`Unknown status: ${status}`);
  }
  const payment = args.payment_status === undefined || args.payment_status === null ? null : reqStr(args.payment_status, "payment_status", 50);
  if (payment !== null && !PAYMENT_STATUSES.includes(payment)) {
    throw new Error(`Unknown payment_status: ${payment}`);
  }
  const fulfil = args.fulfilment_status === undefined || args.fulfilment_status === null ? null : reqStr(args.fulfilment_status, "fulfilment_status", 50);
  if (fulfil !== null && !FULFILMENT_STATUSES.includes(fulfil)) {
    throw new Error(`Unknown fulfilment_status: ${fulfil}`);
  }
  const conds = [];
  const params = [];
  if (status !== null) { conds.push("o.status = ?"); params.push(status); }
  if (payment !== null) { conds.push("o.payment_status = ?"); params.push(payment); }
  if (fulfil !== null) { conds.push("o.fulfilment_status = ?"); params.push(fulfil); }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const rows = await qAll(
    db,
    `SELECT o.*, p.name AS pack_name, v.name AS vendor_name, v.slug AS vendor_slug FROM orders o
     JOIN packs p ON p.id = o.pack_id
     JOIN vendors v ON v.id = o.vendor_id
     ${where} ORDER BY o.id DESC LIMIT 200`,
    params,
  );
  const orders = [];
  for (const r of rows) {
    const o = rowToOrder(r);
    o.dishes = await loadOrderDishes(db, r.id);
    orders.push(o);
  }
  return { orders };
}

async function adminListAuditLog(db, args, env, auth) {
  requireAdmin(auth);
  let limit = 50;
  if (args.limit !== undefined && args.limit !== null) {
    limit = reqInt(args.limit, "limit");
    if (limit < 1 || limit > 200) throw new Error("limit must be 1-200");
  }
  const rows = await qAll(db, "SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?", [limit]);
  return {
    entries: rows.map((r) => ({
      id: r.id,
      actor: r.actor,
      action: r.action,
      target_type: r.target_type,
      target_id: r.target_id,
      details: (() => { try { return JSON.parse(r.details || "null"); } catch { return r.details; } })(),
      created_at: r.created_at,
    })),
  };
}

const ACTIONS = {
  // Customer (public)
  getVendorPage,
  getDirectory,
  listVendors,
  placeOrder,
  // Vendor sign-in (public endpoints)
  loginWithPin,
  requestMagicLink,
  verifyMagicLink,
  logout,
  whoAmI,
  // Vendor (session, MCP bearer or admin)
  getMyVendor,
  updateVendorProfile,
  listOrders,
  publishMenu,
  setOrderingPaused,
  updateOrderStatus,
  deleteOrder,
  deleteMenu,
  activateMenu,
  setVendorPin,
  // Super-admin (admin session or MCP bearer)
  adminLogin,
  adminLogout,
  adminListVendors,
  adminAddVendor,
  adminUpdateVendor,
  adminSetVendorActive,
  adminListOrders,
  adminListAuditLog,
  getGuide: async () => ({ guide: GUIDE }),
};

async function callAction(db, action, args, env, auth) {
  const fn = ACTIONS[action];
  if (!fn) throw new Error(`Unknown action: ${action}`);
  return await fn(db, args || {}, env || {}, auth || { vendor: null, admin: null, mcp: false });
}

// ---------- MCP server ----------
// Streamable HTTP at POST /mcp, MCP protocol 2025-03-26, JSON-RPC 2.0.
// Hand-rolled (no SDK in the Worker bundle). Every tool mirrors a Worker
// action 1:1. Auth: Authorization: Bearer <MCP_TOKEN> (Worker secret);
// missing secret or wrong token -> HTTP 401. Nothing here changes
// POST /actions or the web UI.

const PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_VERSIONS = ["2025-03-26", "2025-06-18", "2024-11-05"];
const GUIDE_URI = "food-ordering://guide";
const SERVER_NAME = "sri-lankan-food-ordering";

function validateArgs(args, spec) {
  for (const [field, rule] of Object.entries(spec)) {
    const v = args[field];
    if (v === undefined || v === null) {
      if (rule.required) throw new Error(`Missing required argument: ${field}`);
      continue;
    }
    if (rule.type === "string" && typeof v !== "string") throw new Error(`${field} must be a string`);
    if (rule.type === "integer" && !isInt(v)) throw new Error(`${field} must be an integer`);
    if (rule.type === "boolean" && typeof v !== "boolean") throw new Error(`${field} must be a boolean`);
    if (rule.type === "array" && !Array.isArray(v)) throw new Error(`${field} must be an array`);
    if (rule.type === "object" && (typeof v !== "object" || Array.isArray(v))) {
      throw new Error(`${field} must be an object`);
    }
  }
}

const TOOLS = [
  {
    name: "list_vendors",
    description:
      "List the food vendors on the site (one ordering page per vendor). Each vendor has a slug used by the other tools. Active vendors only, unless include_inactive is true.",
    inputSchema: {
      type: "object",
      properties: {
        include_inactive: { type: "boolean", description: "Include deactivated vendors (admin view)" },
      },
      required: [],
    },
    spec: { include_inactive: { type: "boolean", required: false } },
    action: "listVendors",
  },
  {
    name: "get_menu",
    description:
      "Get a vendor's current week's menu: dishes (curries and extras), packs with prices and freebies, the menu date, the order deadline, and whether ordering is open right now. Use this first before placing an order.",
    inputSchema: {
      type: "object",
      properties: { vendor_slug: { type: "string", description: "Vendor slug, e.g. ambula" } },
      required: ["vendor_slug"],
    },
    spec: { vendor_slug: { type: "string", required: true } },
    mapArgs: (a) => ({ slug: a.vendor_slug }),
    action: "getVendorPage",
  },
  {
    name: "place_order",
    description:
      "Place an order for a vendor's current menu. dish_ids must list exactly as many curries as the pack includes (5 for the 5-curries pack, 7 for the all-7 pack). Optional fulfilment: delivery (default, needs an address) or pickup (no address needed — the customer collects the order). Optional payment_method: etransfer (default — the result gives the vendor's e-transfer email and the order number to put in the transfer message) or cash (pay in cash on delivery/pickup, no e-transfer details). The order starts with payment awaiting_payment and fulfilment received until the vendor confirms the transfer arrived. If WhatsApp is configured, the vendor also gets a WhatsApp message with the order details; the order result reports its delivery status (sent / failed / not_configured).",
    inputSchema: {
      type: "object",
      properties: {
        vendor_slug: { type: "string" },
        menu_id: { type: "integer" },
        pack_id: { type: "integer" },
        dish_ids: { type: "array", items: { type: "integer" }, description: "Curry dish ids, exactly pack dish_count of them" },
        extra_ids: { type: "array", items: { type: "integer" }, description: "Optional extra dish ids" },
        customer_name: { type: "string" },
        customer_phone: { type: "string" },
        address: { type: "string", description: "Required for delivery; leave out for pickup" },
        postal_code: { type: "string" },
        notes: { type: "string" },
        fulfilment: { type: "string", enum: ["delivery", "pickup"], description: "Optional, default delivery" },
        payment_method: { type: "string", enum: ["etransfer", "cash"], description: "Optional, default etransfer" },
      },
      required: ["vendor_slug", "menu_id", "pack_id", "dish_ids", "customer_name", "customer_phone"],
    },
    spec: {
      vendor_slug: { type: "string", required: true },
      menu_id: { type: "integer", required: true },
      pack_id: { type: "integer", required: true },
      dish_ids: { type: "array", required: true },
      extra_ids: { type: "array", required: false },
      customer_name: { type: "string", required: true },
      customer_phone: { type: "string", required: true },
      address: { type: "string", required: false },
      postal_code: { type: "string", required: false },
      notes: { type: "string", required: false },
      fulfilment: { type: "string", required: false },
      payment_method: { type: "string", required: false },
    },
    mapArgs: (a) => ({
      slug: a.vendor_slug,
      menu_id: a.menu_id,
      pack_id: a.pack_id,
      dish_ids: a.dish_ids,
      extra_ids: a.extra_ids,
      customer_name: a.customer_name,
      customer_phone: a.customer_phone,
      address: a.address,
      postal_code: a.postal_code,
      notes: a.notes,
      fulfilment: a.fulfilment,
      payment_method: a.payment_method,
    }),
    action: "placeOrder",
  },
  {
    name: "list_orders",
    description:
      "List a vendor's orders, newest first, with customer, pack, dishes picked, address, phone, total, fulfilment (delivery/pickup), payment method (etransfer/cash), payment_status (awaiting_payment, paid, refunded, cancelled) and fulfilment_status (received, preparing, ready, delivered, picked_up, cancelled). Optionally filter by payment_status, fulfilment_status, or the legacy single status.",
    inputSchema: {
      type: "object",
      properties: {
        vendor_slug: { type: "string" },
        payment_status: { type: "string", enum: PAYMENT_STATUSES },
        fulfilment_status: { type: "string", enum: FULFILMENT_STATUSES },
        status: { type: "string", enum: ORDER_STATUSES, description: "Legacy single status filter" },
      },
      required: ["vendor_slug"],
    },
    spec: {
      vendor_slug: { type: "string", required: true },
      payment_status: { type: "string", required: false },
      fulfilment_status: { type: "string", required: false },
      status: { type: "string", required: false },
    },
    mapArgs: (a) => ({ slug: a.vendor_slug, payment_status: a.payment_status, fulfilment_status: a.fulfilment_status, status: a.status }),
    action: "listOrders",
  },
  {
    name: "update_order_status",
    description:
      "Update an order's payment and/or fulfilment status, independently. Payment: awaiting_payment -> paid when the customer's e-transfer arrives (cash orders are paid on delivery or pickup); a paid order can be refunded; cancelling an unpaid order also cancels its payment. Fulfilment: received -> preparing -> ready -> delivered, or picked_up when the customer collects it; cancel while the order is still open. Give payment_status and/or fulfilment_status. The legacy single `status` still works and maps to both tracks (awaiting_payment = unpaid + received, confirmed = paid + received, ready = paid + ready, delivered/picked_up = paid + delivered/picked_up, cancelled = cancelled on both; cancelling a paid order this way refunds it).",
    inputSchema: {
      type: "object",
      properties: {
        order_id: { type: "integer" },
        payment_status: { type: "string", enum: PAYMENT_STATUSES },
        fulfilment_status: { type: "string", enum: FULFILMENT_STATUSES },
        status: { type: "string", enum: ORDER_STATUSES, description: "Legacy single status — maps to both tracks" },
      },
      required: ["order_id"],
    },
    spec: {
      order_id: { type: "integer", required: true },
      payment_status: { type: "string", required: false },
      fulfilment_status: { type: "string", required: false },
      status: { type: "string", required: false },
    },
    action: "updateOrderStatus",
  },
  {
    name: "publish_menu",
    description:
      "Publish a vendor's next weekly menu. The new menu becomes the current one; the previous active menu is archived. Dishes are {name, detail, category (curry|extra), is_halal, price_cents}; packs are {name, dish_count, price_cents, freebies}. deadline_at is an ISO date/time with the Vancouver offset, e.g. 2026-12-17T18:00:00-07:00. Optional image_b64: a data:image/... URL of the week's flyer photo, shown as the hero on the customer page.",
    inputSchema: {
      type: "object",
      properties: {
        vendor_slug: { type: "string" },
        label: { type: "string" },
        menu_date: { type: "string", description: "YYYY-MM-DD" },
        deadline_at: { type: "string", description: "ISO date/time, e.g. 2026-12-17T18:00:00-07:00" },
        dishes: { type: "array", items: { type: "object" } },
        packs: { type: "array", items: { type: "object" } },
        image_b64: { type: "string", description: "Optional data:image/... URL of the week's flyer photo" },
      },
      required: ["vendor_slug", "label", "menu_date", "deadline_at", "dishes", "packs"],
    },
    spec: {
      vendor_slug: { type: "string", required: true },
      label: { type: "string", required: true },
      menu_date: { type: "string", required: true },
      deadline_at: { type: "string", required: true },
      dishes: { type: "array", required: true },
      packs: { type: "array", required: true },
      image_b64: { type: "string", required: false },
    },
    mapArgs: (a) => ({
      slug: a.vendor_slug,
      label: a.label,
      menu_date: a.menu_date,
      deadline_at: a.deadline_at,
      dishes: a.dishes,
      packs: a.packs,
      image_b64: a.image_b64,
    }),
    action: "publishMenu",
  },
  {
    name: "pause_ordering",
    description:
      "Pause or resume ordering for a vendor with one tap (e.g. sold out). Paused vendors show orders closed on their page.",
    inputSchema: {
      type: "object",
      properties: {
        vendor_slug: { type: "string" },
        paused: { type: "boolean" },
      },
      required: ["vendor_slug", "paused"],
    },
    spec: {
      vendor_slug: { type: "string", required: true },
      paused: { type: "boolean", required: true },
    },
    mapArgs: (a) => ({ slug: a.vendor_slug, paused: a.paused }),
    action: "setOrderingPaused",
  },
  {
    name: "set_vendor_pin",
    description:
      "Set or reset a vendor's 6-digit sign-in PIN (stored only as a salted hash). The vendor then signs in on the site with that PIN. The PIN is never logged.",
    inputSchema: {
      type: "object",
      properties: {
        vendor_slug: { type: "string" },
        pin: { type: "string", description: "6 digits" },
      },
      required: ["vendor_slug", "pin"],
    },
    spec: {
      vendor_slug: { type: "string", required: true },
      pin: { type: "string", required: true },
    },
    mapArgs: (a) => ({ slug: a.vendor_slug, pin: a.pin }),
    action: "setVendorPin",
  },
  {
    name: "delete_order",
    description:
      "Delete an order permanently (test cleanup — the vendor web actions need a session, so this bearer-protected tool is the way to remove test orders). Deletes the order and its dish rows.",
    inputSchema: {
      type: "object",
      properties: { order_id: { type: "integer" } },
      required: ["order_id"],
    },
    spec: { order_id: { type: "integer", required: true } },
    action: "deleteOrder",
  },
  {
    name: "add_vendor",
    description:
      "Add a new vendor (a new ordering page). The slug must be unique and lowercase with hyphens. The vendor starts active with ordering open; set a PIN with set_vendor_pin so they can sign in.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        slug: { type: "string", description: "lowercase, hyphens, e.g. grandma-menu" },
        phone: { type: "string" },
        email: { type: "string", description: "Enables email magic-link sign-in once set" },
        delivery_area: { type: "string" },
        delivery_radius_km: { type: "integer" },
        delivery_center: { type: "string" },
        etransfer_email: { type: "string" },
        tagline: { type: "string" },
      },
      required: ["name", "slug"],
    },
    spec: {
      name: { type: "string", required: true },
      slug: { type: "string", required: true },
      phone: { type: "string", required: false },
      email: { type: "string", required: false },
      delivery_area: { type: "string", required: false },
      delivery_radius_km: { type: "integer", required: false },
      delivery_center: { type: "string", required: false },
      etransfer_email: { type: "string", required: false },
      tagline: { type: "string", required: false },
    },
    action: "adminAddVendor",
  },
  {
    name: "update_vendor",
    description:
      "Edit a vendor's details (name, slug, phone, email, delivery area, e-transfer email, tagline, logo_b64 data:image/... URL, ordering_paused, active). Only the fields given are changed. Identify the vendor by vendor_slug or vendor_id.",
    inputSchema: {
      type: "object",
      properties: {
        vendor_slug: { type: "string" },
        vendor_id: { type: "integer" },
        name: { type: "string" },
        slug: { type: "string" },
        phone: { type: "string" },
        email: { type: "string" },
        delivery_area: { type: "string" },
        delivery_radius_km: { type: "integer" },
        delivery_center: { type: "string" },
        etransfer_email: { type: "string" },
        tagline: { type: "string" },
        logo_b64: { type: "string", description: "data:image/... URL of the vendor logo, shown on their ordering page and in the directory" },
        ordering_paused: { type: "boolean" },
        active: { type: "boolean" },
      },
      required: [],
    },
    spec: {
      vendor_slug: { type: "string", required: false },
      vendor_id: { type: "integer", required: false },
      name: { type: "string", required: false },
      slug: { type: "string", required: false },
      phone: { type: "string", required: false },
      email: { type: "string", required: false },
      delivery_area: { type: "string", required: false },
      delivery_radius_km: { type: "integer", required: false },
      delivery_center: { type: "string", required: false },
      etransfer_email: { type: "string", required: false },
      tagline: { type: "string", required: false },
      logo_b64: { type: "string", required: false },
      ordering_paused: { type: "boolean", required: false },
      active: { type: "boolean", required: false },
    },
    action: "adminUpdateVendor",
  },
  {
    name: "deactivate_vendor",
    description:
      "Deactivate a vendor — their page stops taking orders and they cannot sign in, but their past orders are kept. Reactivate with update_vendor (active: true).",
    inputSchema: {
      type: "object",
      properties: { vendor_slug: { type: "string" } },
      required: ["vendor_slug"],
    },
    spec: { vendor_slug: { type: "string", required: true } },
    mapArgs: (a) => ({ vendor_slug: a.vendor_slug, active: false }),
    action: "adminSetVendorActive",
  },
  {
    name: "list_all_orders",
    description:
      "List orders across ALL vendors, newest first, with the vendor name on each order. Optionally filter by payment_status, fulfilment_status, or the legacy single status.",
    inputSchema: {
      type: "object",
      properties: {
        payment_status: { type: "string", enum: PAYMENT_STATUSES },
        fulfilment_status: { type: "string", enum: FULFILMENT_STATUSES },
        status: { type: "string", enum: ORDER_STATUSES, description: "Legacy single status filter" },
      },
      required: [],
    },
    spec: {
      payment_status: { type: "string", required: false },
      fulfilment_status: { type: "string", required: false },
      status: { type: "string", required: false },
    },
    action: "adminListOrders",
  },
  {
    name: "list_audit_log",
    description:
      "Read the admin audit log, newest first: every admin action (vendor added/edited/deactivated, PIN set/reset, ordering paused/resumed, admin login) with actor (mcp or admin-web), target and details. Secrets are never logged.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", description: "Default 50, max 200" } },
      required: [],
    },
    spec: { limit: { type: "integer", required: false } },
    action: "adminListAuditLog",
  },
  {
    name: "get_guide",
    description:
      "Return the food-ordering guide as Markdown: how vendors sell (weekly specials, pack pricing, deadlines, delivery, e-transfer), the vendor workflow, and the MCP tools. Read this before placing or managing orders.",
    inputSchema: { type: "object", properties: {}, required: [] },
    spec: {},
    action: "getGuide",
  },
];

function rpcOk(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcErr(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolResult(text, isError = false) {
  const out = { content: [{ type: "text", text }] };
  if (isError) out.isError = true;
  return out;
}

async function mcpDispatch(msg, deps) {
  const id = (msg.id ?? null);
  const method = msg.method;
  if (typeof method !== "string") {
    return rpcErr(id, -32600, "Invalid Request: missing method");
  }
  const isNotification = !("id" in msg);

  switch (method) {
    case "initialize": {
      const params = (msg.params ?? {});
      const requested = params.protocolVersion;
      const version =
        typeof requested === "string" && SUPPORTED_VERSIONS.includes(requested)
          ? requested
          : PROTOCOL_VERSION;
      return rpcOk(id, {
        protocolVersion: version,
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: SERVER_NAME, version: "1.0.0" },
        instructions:
          "Sri Lankan Food Ordering: one ordering page per vendor for the home food vendors in 'SriLankan FOOD in BC, Canada'. Use get_guide first, then get_menu to see the current week's menu before placing an order. Payment is by e-transfer; orders start as awaiting_payment until the vendor confirms the transfer.",
      });
    }
    case "ping":
      return rpcOk(id, {});
    case "tools/list":
      return rpcOk(id, {
        tools: TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });
    case "tools/call": {
      const params = (msg.params ?? {});
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) {
        return rpcOk(id, toolResult(`Unknown tool: ${String(params.name)}`, true));
      }
      const args = params.arguments ?? {};
      try {
        validateArgs(args, tool.spec);
        const mapped = tool.mapArgs ? tool.mapArgs(args) : args;
        const result =
          tool.action === "getGuide"
            ? { guide: GUIDE }
            : await deps.callAction(tool.action, mapped);
        return rpcOk(id, toolResult(JSON.stringify(result)));
      } catch (e) {
        const message = e instanceof Error ? e.message : "Tool call failed";
        return rpcOk(id, toolResult(message, true));
      }
    }
    case "resources/list":
      return rpcOk(id, {
        resources: [
          {
            uri: GUIDE_URI,
            name: "Food Ordering Guide",
            description:
              "How the vendors sell (weekly specials, pack pricing, deadlines, delivery, e-transfer), the vendor workflow, and the MCP tools — the same content as the get_guide tool.",
            mimeType: "text/markdown",
          },
        ],
      });
    case "resources/read": {
      const params = (msg.params ?? {});
      if (params.uri !== GUIDE_URI) {
        return rpcErr(id, -32602, `Unknown resource: ${String(params.uri)}`);
      }
      return rpcOk(id, {
        contents: [{ uri: GUIDE_URI, mimeType: "text/markdown", text: GUIDE }],
      });
    }
    case "resources/templates/list":
      return rpcOk(id, { resourceTemplates: [] });
    default:
      if (method.startsWith("notifications/")) return null;
      if (isNotification) return null;
      return rpcErr(id, -32601, `Method not found: ${method}`);
  }
}

async function handleMcp(request, deps) {
  // Auth first, before parsing the body. Fail closed if the secret is unset.
  const auth = request.headers.get("authorization") ?? "";
  if (!deps.token || auth !== `Bearer ${deps.token}`) {
    let id = null;
    try {
      const body = await request.clone().json();
      if (body && typeof body.id !== "undefined") id = body.id;
    } catch {
      // Unparseable body: keep id null.
    }
    return new Response(
      JSON.stringify(rpcErr(id, -32000, "Unauthorized: missing or invalid Bearer <redacted>")),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify(rpcErr(null, -32700, "Parse error")), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  const messages = Array.isArray(body) ? body : [body];
  const responses = [];
  for (const m of messages) {
    if (!m || typeof m !== "object") {
      responses.push(rpcErr(null, -32600, "Invalid Request"));
      continue;
    }
    const res = await mcpDispatch(m, deps);
    if (res) responses.push(res);
  }

  if (responses.length === 0) {
    return new Response(null, { status: 202 });
  }
  const payload = Array.isArray(body) ? responses : responses[0];
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// ---------- Web UI (mobile-first SPA, no build step) ----------

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function pageHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Sri Lankan Food Ordering</title>
<style>
:root{--green:#1d4d2b;--green2:#2c6b3f;--cream:#faf6ee;--card:#fffdf7;--ink:#26221a;--muted:#6f6a5c;--red:#b3341f;--gold:#d9a441;--line:#e5dcc8;--ok:#1e7a34}
*{box-sizing:border-box}
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:var(--cream);color:var(--ink);line-height:1.45}
.wrap{max-width:640px;margin:0 auto;padding:0 14px 92px}
header{background:var(--green);color:#fff;padding:18px 16px 14px;text-align:center}
header h1{margin:0;font-size:26px;letter-spacing:.5px}
header .tag{opacity:.9;font-size:14px;margin-top:2px}
header .phone{margin-top:6px;font-size:14px}
header .phone a{color:#ffe9a8;text-decoration:none}
.hero{margin:14px 0 0;border-radius:14px;overflow:hidden;box-shadow:0 2px 10px rgba(0,0,0,.18)}
.hero img{display:block;width:100%;height:auto}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px;margin-top:14px}
.card h2{margin:0 0 4px;font-size:19px;color:var(--green)}
.card h3{margin:14px 0 6px;font-size:16px;color:var(--green)}
.muted{color:var(--muted);font-size:13px}
.deadline{background:#fff4d6;border:1px solid var(--gold);border-radius:12px;padding:12px;margin-top:14px;text-align:center}
.deadline .big{font-size:22px;font-weight:700;color:var(--red)}
.deadline.closed{background:#fdeceb;border-color:#e0a49c}
.deadline.closed .big{color:var(--red)}
.pack{display:block;border:2px solid var(--line);border-radius:12px;padding:12px;margin-top:8px;cursor:pointer;background:#fff}
.pack.sel{border-color:var(--green);background:#eef6ee}
.pack .name{font-weight:700;font-size:17px}
.pack .price{font-size:22px;font-weight:800;color:var(--green)}
.pack .free{color:var(--muted);font-size:13px}
.dish{display:flex;gap:10px;align-items:flex-start;border:1px solid var(--line);border-radius:10px;padding:10px;margin-top:8px;background:#fff;cursor:pointer}
.dish.sel{border-color:var(--green);background:#eef6ee}
.dish.dis{opacity:.55;cursor:not-allowed}
.dish input{margin-top:3px;width:18px;height:18px;accent-color:var(--green)}
.dish .nm{font-weight:600}
.dish .dt{color:var(--muted);font-size:13px}
.badge{display:inline-block;background:var(--green);color:#fff;border-radius:20px;padding:1px 8px;font-size:11px;margin-left:6px;vertical-align:1px}
.badge.gold{background:var(--gold);color:#3a2c05}
.notice{background:#fff4d6;border:1px solid var(--gold);border-radius:10px;padding:10px;margin-top:10px;font-size:14px;display:none}
.notice.show{display:block}
label{display:block;font-size:13px;font-weight:600;margin-top:12px}
input[type=text],input[type=tel],input[type=password],input[type=date],input[type=datetime-local],input[type=number],textarea,select{width:100%;padding:11px;border:1px solid #c9c0a8;border-radius:10px;font-size:16px;margin-top:4px;background:#fff;font-family:inherit}
textarea{min-height:90px}
button.btn{display:block;width:100%;padding:14px;border:0;border-radius:12px;background:var(--green);color:#fff;font-size:17px;font-weight:700;margin-top:16px;cursor:pointer}
button.btn:disabled{background:#9a958a;cursor:not-allowed}
button.btn.red{background:var(--red)}
button.btn.ghost{background:#fff;color:var(--green);border:2px solid var(--green)}
button.small{width:auto;display:inline-block;padding:8px 14px;font-size:14px;margin:6px 6px 0 0}
.chip{display:inline-block;padding:7px 12px;border-radius:20px;border:1px solid var(--line);background:#fff;font-size:13px;margin:4px 4px 0 0;cursor:pointer}
.chip.sel{background:var(--green);color:#fff;border-color:var(--green)}
.order{border:1px solid var(--line);border-radius:12px;padding:12px;margin-top:10px;background:#fff;cursor:pointer}
.seg{display:flex;gap:8px;margin-top:8px}
.seg button{flex:1;padding:14px;border:2px solid var(--line);border-radius:12px;background:#fff;font-size:16px;font-weight:700;color:var(--ink);cursor:pointer}
.seg button.sel{border-color:var(--green);background:#eef6ee;color:var(--green)}
.form-row{border:1px solid var(--line);border-radius:10px;padding:10px;margin-top:8px;background:#fff}
.rowline{display:flex;gap:8px;margin-top:8px}
.rowline input,.rowline select{flex:1;min-width:0;margin-top:0}
.check{display:flex;align-items:center;gap:8px;font-size:15px;font-weight:600;margin-top:0;flex:1}
.check input{width:20px;height:20px;accent-color:var(--green)}
input[type=file]{font-size:15px;padding:8px 0}
.flyer-preview{width:100%;border-radius:10px;margin-top:8px}
.detail-line{margin:8px 0}
.detail-line b{color:var(--green)}
.order .top{display:flex;justify-content:space-between;gap:8px;align-items:baseline}
.order .num{font-weight:800;font-size:16px}
.status{display:inline-block;border-radius:20px;padding:2px 10px;font-size:12px;font-weight:700}
.st-awaiting_payment{background:#fff4d6;color:#7a5b00}
.st-confirmed{background:#dbeafe;color:#1d4ed8}
.st-ready{background:#e9d5ff;color:#6b21a8}
.st-delivered{background:#dcfce7;color:#166534}
.st-picked_up{background:#cffafe;color:#155e75}
.st-cancelled{background:#fee2e2;color:#991b1b}
.st-paid{background:#dcfce7;color:#166534}
.st-refunded{background:#e9d5ff;color:#6b21a8}
.st-received{background:#dbeafe;color:#1d4ed8}
.st-preparing{background:#fef3c7;color:#92400e}
.etransfer{background:#eef6ee;border:1px solid var(--green);border-radius:12px;padding:14px;margin-top:14px}
.etransfer .email{font-size:19px;font-weight:800;word-break:break-all}
.placeholder-note{background:#fff4d6;border:1px solid var(--gold);border-radius:8px;padding:8px;margin-top:8px;font-size:13px}
.tabs{position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid var(--line);display:flex;justify-content:center;padding:8px 8px calc(8px + env(safe-area-inset-bottom));z-index:10}
.tabs button{flex:1;max-width:300px;padding:12px;border:0;background:none;font-size:16px;font-weight:700;color:var(--muted);cursor:pointer}
.tabs button.sel{color:var(--green)}
footer{text-align:center;color:var(--muted);font-size:12px;margin-top:22px}
footer a{color:var(--muted);text-decoration:none}
.audit{font-size:13px;line-height:1.5}
.audit .a-row{border-bottom:1px solid var(--line);padding:8px 0}
.audit .a-act{font-weight:700}
.audit .a-who{color:var(--muted)}
.vsub{color:var(--muted);font-size:13px}
.vhead{display:flex;gap:12px;align-items:flex-start}
.vlogo{width:56px;height:56px;border-radius:12px;object-fit:cover;flex:none;background:#e5dcc8}
.vlogo-ph{display:flex;align-items:center;justify-content:center;background:var(--green);color:#fff;font-size:28px;font-weight:800}
.vlogo-lg{width:96px;height:96px}
.vcard{display:flex;gap:12px;background:#fff;border:1px solid var(--line);border-radius:14px;padding:14px;margin-top:10px;cursor:pointer}
.vinfo{flex:1;min-width:0}
.vname{font-size:18px;font-weight:800}
.vdeal{font-weight:700;margin-top:4px}
.vpacks{color:var(--muted);font-size:14px}
.vdead{font-size:13px;color:var(--red);font-weight:700;margin-top:2px}
.osec{margin-top:10px}
.olab{font-size:11px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.track{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px;padding-top:10px;border-top:1px solid var(--line)}
.tlab{font-size:13px;font-weight:700;color:var(--muted)}
button.btn.abtn{width:auto;flex:1;min-width:120px;padding:12px 8px;font-size:15px;margin-top:0}
.share-row{display:flex;gap:8px;align-items:flex-start}
.share-row input{flex:1;min-width:0}
.share-row .btn{width:auto;margin-top:4px;flex:none}
body.admin-route .tabs{display:none}
body.admin-route footer{display:none}
</style>
</head>
<body>
<header>
  <h1>Sri Lankan Food Ordering</h1>
  <div class="tag">Home food from Sri Lankan vendors in BC, Canada</div>
</header>
<div class="wrap">
  <div id="view-home"></div>
  <div id="view-order" style="display:none"></div>
  <div id="view-vendor" style="display:none"></div>
  <div id="view-admin" style="display:none"></div>
  <footer>Built for the vendors of SriLankan FOOD in BC, Canada.</footer>
</div>
<nav class="tabs">
  <button id="tab-home" class="sel" onclick="showTab('home')">Vendors</button>
  <button id="tab-vendor" onclick="showTab('vendor')">Vendor</button>
</nav>
<script>
var state = { data: null, directory: null, dirNotice: '', vendorSlug: null, vendor: null, loginVendor: null, vendorSection: 'orders', profile: null, profileLogo: undefined, profileNotice: '', packId: null, dishes: {}, extras: {}, zoneMsg: '', zone: null, orders: [], filter: 'all', clockOffset: 0, ticking: false, fulfilment: 'delivery', payMethod: 'etransfer', form: {}, detailId: null, pub: null, pubOpen: false, confirmDeleteId: null, adminDetail: false, admin: { loggedIn: false, vendors: [], orders: [], audit: [], filter: 'all', detailId: null, showAdd: false, editingId: null, pinForId: null, add: {}, edit: {}, notice: '' } };
function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function api(action, args) {
  return fetch('/actions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: action, args: args || {} }) })
    .then(function (r) { return r.json().then(function (j) { if (!j.ok) { var e = new Error(j.error || 'Request failed'); e.status = r.status; throw e; } return j; }); });
}
function showTab(t) {
  document.getElementById('view-home').style.display = t === 'home' ? '' : 'none';
  document.getElementById('view-order').style.display = t === 'order' ? '' : 'none';
  document.getElementById('view-vendor').style.display = t === 'vendor' ? '' : 'none';
  document.getElementById('view-admin').style.display = t === 'admin' ? '' : 'none';
  document.getElementById('tab-home').className = (t === 'home' || t === 'order') ? 'sel' : '';
  document.getElementById('tab-vendor').className = t === 'vendor' ? 'sel' : '';
  if (t === 'home' && !state.directory) loadDirectory();
  if (t === 'vendor') loadVendor();
  if (t === 'admin') loadAdmin();
}
function fmtDate(iso) {
  var d = new Date(iso + 'T12:00:00');
  return d.toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
}
function money(c) { return '$' + (c / 100).toFixed(2); }
function waLabel(s) { if (s === 'sent') return 'sent'; if (s === 'failed') return 'failed to send'; return 'not configured'; }
function curries() { return (state.data ? state.data.dishes : []).filter(function (d) { return d.category === 'curry'; }); }
function extras() { return (state.data ? state.data.dishes : []).filter(function (d) { return d.category === 'extra'; }); }
function selPack() { return (state.data ? state.data.packs : []).find(function (p) { return p.id === state.packId; }) || null; }
function pickedCount() { return Object.keys(state.dishes).length; }

function load() {
  // Magic-link sign-in works from any URL: verify first, then open the
  // Vendor tab (loadVendor picks up the new session).
  var q = new URLSearchParams(location.search);
  var token = q.get('token');
  if (token) {
    api('verifyMagicLink', { token: token }).then(function () {
      history.replaceState(null, '', location.pathname);
      showTab('vendor');
    }).catch(function () {
      history.replaceState(null, '', location.pathname);
      showTab('vendor');
    });
    return;
  }
  // Admin lives only at /admin — no tab, no footer link.
  var path = location.pathname;
  if (path === '/admin' || path === '/admin/') {
    document.body.classList.add('admin-route');
    api('getDirectory', {}).then(function (j) {
      state.directory = j;
      state.data = { admin_setup: j.admin_setup, email_signin_available: j.email_signin_available };
      showTab('admin');
    }).catch(function (e) {
      document.getElementById('view-admin').innerHTML = '<div class="card"><h2>Admin</h2><p class="muted">' + esc(e.message) + '</p></div>';
      showTab('admin');
    });
    return;
  }
  var slug = q.get('vendor');
  if (slug) { loadVendorPage(slug); return; }
  loadDirectory();
}
function loadDirectory() {
  api('getDirectory', {}).then(function (j) {
    state.directory = j;
    renderHome();
    showTab('home');
  }).catch(function (e) {
    document.getElementById('view-home').innerHTML = '<div class="card"><h2>Could not load vendors</h2><p class="muted">' + esc(e.message) + '</p></div>';
    showTab('home');
  });
}
function loadVendorPage(slug) {
  api('getVendorPage', { slug: slug }).then(function (j) {
    state.data = j;
    state.vendorSlug = slug;
    state.clockOffset = Date.parse(j.server_now) - Date.now();
    state.packId = null; state.dishes = {}; state.extras = {}; state.form = {};
    var first = j.packs[0];
    if (first) { state.packId = first.id; }
    if (selPack() && selPack().dish_count === 7) {
      curries().forEach(function (d) { state.dishes[d.id] = true; });
    }
    document.title = j.vendor.name + ' — Sri Lankan Food Ordering';
    renderOrder();
    if (!state.ticking) { state.ticking = true; setInterval(tick, 1000); }
    tick();
    showTab('order');
  }).catch(function () {
    // Unknown or deactivated vendor: fall back to the directory.
    state.dirNotice = 'That vendor is not available right now.';
    loadDirectory();
  });
}
function openVendor(slug) {
  history.pushState(null, '', '/?vendor=' + encodeURIComponent(slug));
  loadVendorPage(slug);
  window.scrollTo(0, 0);
}
function backToDirectory() {
  history.pushState(null, '', '/');
  document.title = 'Sri Lankan Food Ordering';
  loadDirectory();
  window.scrollTo(0, 0);
}
window.addEventListener('popstate', function () { load(); });
function renderHome() {
  var dir = state.directory;
  var h = '';
  if (state.dirNotice) { h += '<div class="notice show">' + esc(state.dirNotice) + '</div>'; state.dirNotice = ''; }
  h += '<div class="card"><h2>This week\\'s specials</h2><p class="muted">Home food from Sri Lankan vendors in BC, Canada. Tap a vendor to see their menu and order.</p></div>';
  if (!dir || !dir.vendors.length) {
    h += '<div class="card"><p class="muted">No vendors yet.</p></div>';
    document.getElementById('view-home').innerHTML = h;
    return;
  }
  dir.vendors.forEach(function (v) {
    h += '<div class="vcard" onclick="openVendor(\\'' + v.slug + '\\')">';
    if (v.logo_b64) h += '<img class="vlogo" src="' + v.logo_b64 + '" alt="">';
    else h += '<div class="vlogo vlogo-ph">' + esc(v.name.charAt(0)) + '</div>';
    h += '<div class="vinfo"><div class="vname">' + esc(v.name) + '</div>'
      + '<div class="vsub">' + esc(v.tagline || '') + '</div>';
    if (v.menu) {
      h += '<div class="vdeal">' + esc(v.menu.label) + ' · ' + esc(fmtDate(v.menu.menu_date)) + '</div>'
        + '<div class="vpacks">' + v.menu.packs.map(function (p) { return esc(p.name) + ' ' + money(p.price_cents); }).join(' · ') + '</div>'
        + (v.ordering_paused
          ? '<div class="vdead">Ordering paused</div>'
          : v.menu.ordering_open
            ? '<div class="vdead">Order by ' + esc(new Date(v.menu.deadline_at).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })) + '</div>'
            : '<div class="vdead">Orders closed for this week</div>');
    } else {
      h += '<div class="vsub">No menu this week yet.</div>';
    }
    h += '</div></div>';
  });
  document.getElementById('view-home').innerHTML = h;
}
function tick() {
  var el = document.getElementById('countdown');
  if (!el || !state.data || !state.data.menu) return;
  var now = Date.now() + state.clockOffset;
  var ms = Date.parse(state.data.menu.deadline_at) - now;
  if (ms <= 0) { el.textContent = 'Orders are closed for this week.'; return; }
  var s = Math.floor(ms / 1000);
  var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  el.textContent = 'Order in the next ' + h + 'h ' + (m < 10 ? '0' : '') + m + 'm ' + (ss < 10 ? '0' : '') + ss + 's';
}
function renderOrder() {
  // Keep anything already typed if the view re-renders (e.g. after
  // picking a dish or switching delivery/pickup).
  var f = state.form;
  ['cname', 'cphone', 'caddr', 'cnotes', 'postal'].forEach(function (id) { var el = document.getElementById(id); if (el) f[id] = el.value; });
  var d = state.data, v = d.vendor, m = d.menu;
  var h = '';
  h += '<button class="btn small ghost" onclick="backToDirectory()">← All vendors</button>';
  h += '<div class="card"><div class="vhead">';
  if (v.logo_b64) h += '<img class="vlogo" src="' + v.logo_b64 + '" alt="">';
  else h += '<div class="vlogo vlogo-ph">' + esc(v.name.charAt(0)) + '</div>';
  h += '<div><h2 style="margin:0">' + esc(v.name) + '</h2><div class="vsub">' + esc(v.tagline || '') + '</div>'
    + (v.phone ? '<div class="vsub">Order by phone: <a href="tel:' + esc(v.phone.replace(/[^0-9+]/g, '')) + '">' + esc(v.phone) + '</a></div>' : '')
    + '</div></div></div>';
  // The default flyer is Ambula's; other vendors show their own menu
  // photo or no hero at all.
  var heroSrc = (m && m.image_b64) ? m.image_b64 : (v.slug === 'ambula' ? '/flyer.jpg' : null);
  if (heroSrc) h += '<div class="hero"><img src="' + heroSrc + '" alt="' + esc(v.name) + ' menu flyer"></div>';
  if (!m) {
    h += '<div class="card"><h2>No menu this week</h2><p class="muted">' + esc(v.name) + ' has not published this week\\'s menu yet. Check back soon.</p></div>';
    document.getElementById('view-order').innerHTML = h;
    return;
  }
  var closed = !d.ordering_open;
  h += '<div class="card"><h2>' + esc(m.label) + ' — ' + esc(fmtDate(m.menu_date)) + '</h2>'
    + '<p class="muted">' + esc(v.delivery_area) + '</p></div>';
  h += '<div class="deadline' + (closed ? ' closed' : '') + '">'
    + (closed
      ? '<div class="big">Orders are closed for this week</div><div class="muted">Next week\\'s menu will be published soon.</div>'
      : '<div class="muted">Order before ' + esc(new Date(m.deadline_at).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })) + '</div><div class="big" id="countdown"></div>')
    + '</div>';
  h += '<div class="card"><h2>1. Choose your pack</h2>';
  d.packs.forEach(function (p) {
    h += '<div class="pack' + (state.packId === p.id ? ' sel' : '') + '" onclick="selectPack(' + p.id + ')">'
      + '<div class="name">' + esc(p.name) + '</div>'
      + '<div class="price">' + money(p.price_cents) + '</div>'
      + '<div class="free">' + esc(p.freebies) + '</div></div>';
  });
  h += '</div>';
  var pack = selPack();
  h += '<div class="card"><h2>2. Pick your curries</h2>';
  if (pack) {
    h += '<p class="muted" id="pick-count">' + pickedCount() + ' of ' + pack.dish_count + ' picked</p>';
  }
  curries().forEach(function (c) {
    var dis = closed || (pack && pack.dish_count === 7);
    var sel = !!state.dishes[c.id];
    h += '<div class="dish' + (sel ? ' sel' : '') + (dis ? ' dis' : '') + '" onclick="toggleDish(' + c.id + ')">'
      + '<input type="checkbox" ' + (sel ? 'checked' : '') + (dis ? ' disabled' : '') + '>'
      + '<div><div class="nm">' + esc(c.name) + (c.is_halal ? '<span class="badge">HALAL</span>' : '') + '</div>'
      + (c.detail ? '<div class="dt">' + esc(c.detail) + '</div>' : '') + '</div></div>';
  });
  h += '<div class="notice" id="pick-notice"></div></div>';
  h += '<div class="card"><h2>3. Extras <span class="muted">(optional)</span></h2>';
  extras().forEach(function (x) {
    var sel = !!state.extras[x.id];
    h += '<div class="dish' + (sel ? ' sel' : '') + (closed ? ' dis' : '') + '" onclick="toggleExtra(' + x.id + ')">'
      + '<input type="checkbox" ' + (sel ? 'checked' : '') + (closed ? ' disabled' : '') + '>'
      + '<div><div class="nm">' + esc(x.name) + '</div>'
      + '<div class="dt">Price on request — mention it in the notes</div></div></div>';
  });
  h += '</div>';
  h += '<div class="card"><h2>4. Delivery or pickup</h2>'
    + '<div class="seg"><button type="button" class="' + (state.fulfilment === 'delivery' ? 'sel' : '') + '" onclick="setFulfilment(\\'delivery\\')">Delivery</button>'
    + '<button type="button" class="' + (state.fulfilment === 'pickup' ? 'sel' : '') + '" onclick="setFulfilment(\\'pickup\\')">Pickup</button></div>';
  if (state.fulfilment === 'pickup') {
    h += '<p class="muted">Pick up your order from ' + esc(v.name) + (v.delivery_center ? ' — ' + esc(v.delivery_center) : '') + '. No delivery address needed.</p>';
  } else {
    h += '<label>Postal code<input type="text" id="postal" placeholder="e.g. V6B 1A1" maxlength="7" value="' + esc(f.postal || '') + '"></label>'
      + '<button class="btn ghost" onclick="checkZone()">Check delivery</button>'
      + '<div class="notice' + (state.zoneMsg ? ' show' : '') + '" id="zone-msg">' + esc(state.zoneMsg) + '</div>'
      + '<p class="muted">' + (v.delivery_area ? esc(v.delivery_area) + ' ' : '') + 'The vendor confirms delivery with your order.</p>';
  }
  h += '</div>';
  h += '<div class="card"><h2>5. Your details</h2>'
    + '<label>Name<input type="text" id="cname" autocomplete="name" value="' + esc(f.cname || '') + '"></label>'
    + '<label>Phone<input type="tel" id="cphone" autocomplete="tel" value="' + esc(f.cphone || '') + '"></label>'
    + (state.fulfilment === 'delivery' ? '<label>Delivery address<input type="text" id="caddr" autocomplete="street-address" placeholder="Street, unit, city" value="' + esc(f.caddr || '') + '"></label>' : '')
    + '<label>Payment</label>'
    + '<div class="seg"><button type="button" class="' + (state.payMethod === 'etransfer' ? 'sel' : '') + '" onclick="setPayMethod(\\'etransfer\\')">E-transfer</button>'
    + '<button type="button" class="' + (state.payMethod === 'cash' ? 'sel' : '') + '" onclick="setPayMethod(\\'cash\\')">Cash</button></div>'
    + '<p class="muted">' + (state.payMethod === 'cash' ? 'Pay in cash when your order is delivered or picked up.' : 'Pay by e-transfer after placing your order — the details are on the next screen.') + '</p>'
    + '<label>Notes for the vendor (optional)<textarea id="cnotes" placeholder="e.g. no spicy, leave at the door">' + esc(f.cnotes || '') + '</textarea></label>'
    + '<div class="notice" id="form-notice"></div>'
    + '<button class="btn" id="place-btn" onclick="submitOrder()"' + (closed ? ' disabled' : '') + '>Place order</button>'
    + '</div>';
  document.getElementById('view-order').innerHTML = h;
}
function setFulfilment(f) { state.fulfilment = f; renderOrder(); }
function setPayMethod(m) { state.payMethod = m; renderOrder(); }
function note(id, msg) {
  var el = document.getElementById(id);
  if (!el) return;
  el.textContent = msg;
  el.className = 'notice show';
}
function selectPack(id) {
  if (!state.data || !state.data.ordering_open) return;
  state.packId = id;
  state.dishes = {};
  var pack = selPack();
  if (pack && pack.dish_count === 7) {
    curries().forEach(function (d) { state.dishes[d.id] = true; });
  }
  renderOrder();
}
function toggleDish(id) {
  if (!state.data || !state.data.ordering_open) return;
  var pack = selPack();
  if (!pack) return;
  if (pack.dish_count === 7) return;
  if (state.dishes[id]) { delete state.dishes[id]; }
  else {
    if (pickedCount() >= pack.dish_count) {
      note('pick-notice', 'The ' + pack.name + ' includes exactly ' + pack.dish_count + ' dishes — unpick one first.');
      return;
    }
    state.dishes[id] = true;
  }
  renderOrder();
}
function toggleExtra(id) {
  if (!state.data || !state.data.ordering_open) return;
  if (state.extras[id]) delete state.extras[id]; else state.extras[id] = true;
  renderOrder();
}
function checkZone() {
  var pc = (document.getElementById('postal').value || '').replace(/\\s+/g, '').toUpperCase();
  state.postal = pc;
  state.form.postal = pc;
  if (!pc) { state.zoneMsg = 'Enter your postal code to check.'; note('zone-msg', state.zoneMsg); return; }
  if (/^V/i.test(pc)) {
    state.zone = 1;
    var area = state.data && state.data.vendor ? state.data.vendor.delivery_area : '';
    state.zoneMsg = 'You are in the Lower Mainland' + (area ? ' — ' + area : '') + '. The vendor will confirm delivery with your order.';
    note('zone-msg', state.zoneMsg);
  } else {
    state.zone = 0;
    state.zoneMsg = 'That postal code is outside our usual delivery area. You can still place the order and the vendor will let you know about delivery.';
    note('zone-msg', state.zoneMsg);
  }
}
function submitOrder() {
  if (!state.data || !state.data.ordering_open) return;
  var pack = selPack();
  if (!pack) { note('form-notice', 'Choose a pack first.'); return; }
  if (pickedCount() !== pack.dish_count) { note('form-notice', 'Pick exactly ' + pack.dish_count + ' curries for the ' + pack.name + '.'); return; }
  var name = document.getElementById('cname').value.trim();
  var phone = document.getElementById('cphone').value.trim();
  var addrEl = document.getElementById('caddr');
  var addr = addrEl ? addrEl.value.trim() : '';
  var notes = document.getElementById('cnotes').value.trim();
  var postalEl = document.getElementById('postal');
  var postal = postalEl ? postalEl.value.trim() : '';
  if (!name || !phone) { note('form-notice', 'Please fill in your name and phone.'); return; }
  if (state.fulfilment === 'delivery' && !addr) { note('form-notice', 'Please fill in your delivery address.'); return; }
  var btn = document.getElementById('place-btn');
  btn.disabled = true; btn.textContent = 'Placing order…';
  api('placeOrder', {
    slug: state.vendorSlug, menu_id: state.data.menu.id, pack_id: pack.id,
    dish_ids: Object.keys(state.dishes).map(function (x) { return parseInt(x, 10); }),
    extra_ids: Object.keys(state.extras).map(function (x) { return parseInt(x, 10); }),
    customer_name: name, customer_phone: phone, address: addr, postal_code: postal, notes: notes,
    fulfilment: state.fulfilment, payment_method: state.payMethod
  }).then(function (j) {
    showConfirmation(j);
  }).catch(function (e) {
    note('form-notice', e.message);
    btn.disabled = false; btn.textContent = 'Place order';
  });
}
function showConfirmation(j) {
  var o = j.order;
  var h = '<div class="card"><h2>Order placed!</h2>'
    + '<p style="font-size:26px;font-weight:800;margin:6px 0">' + esc(o.order_number) + '</p>'
    + '<p><b>' + esc(o.pack_name) + '</b> — ' + money(o.total_cents) + '</p>'
    + '<p class="muted">' + o.dishes.map(function (d) { return esc(d.name); }).join(', ') + '</p>'
    + '<p class="muted">For ' + esc(o.customer_name) + ' — ' + (o.fulfilment === 'pickup' ? 'Pickup from ' + esc(state.data.vendor.name) : esc(o.address)) + '</p></div>';
  if (o.payment_method === 'cash') {
    h += '<div class="etransfer"><h2 style="margin:0 0 6px">Pay in cash</h2>'
      + '<p>Amount: <b>' + money(o.total_cents) + '</b></p>'
      + '<p class="muted">Please pay in cash ' + (o.fulfilment === 'pickup' ? 'when you pick up your order.' : 'when your order is delivered.') + '</p></div>';
  } else {
    h += '<div class="etransfer"><h2 style="margin:0 0 6px">Pay by e-transfer</h2>'
      + '<div class="email">' + esc(j.etransfer_email) + '</div>'
      + '<p>Amount: <b>' + money(o.total_cents) + '</b><br>Message: <b>' + esc(o.order_number) + '</b></p>'
      + '<p class="muted">' + esc(j.payment_note) + '</p>'
      + (j.etransfer_is_placeholder ? '<div class="placeholder-note">The vendor\\'s e-transfer email is a placeholder until they share the real one — your order is still recorded.</div>' : '')
      + '</div>';
  }
  h += '<button class="btn ghost" onclick="location.reload()">Place another order</button>';
  document.getElementById('view-order').innerHTML = h;
  window.scrollTo(0, 0);
}
function loadVendor() {
  var el = document.getElementById('view-vendor');
  api('whoAmI', {}).then(function (j) {
    if (!j.vendor) { renderVendorLogin(''); return; }
    state.vendor = j.vendor;
    return Promise.all([
      api('listOrders', { slug: j.vendor.slug }),
      api('getVendorPage', { slug: j.vendor.slug })
    ]).then(function (res) {
      state.orders = res[0].orders;
      state.data = res[1];
      renderVendor();
    });
  }).catch(function (e) {
    if (e.status === 401) { renderVendorLogin(''); return; }
    el.innerHTML = '<div class="card"><h2>Could not load orders</h2><p class="muted">' + esc(e.message) + '</p></div>';
  });
}
function renderVendorLogin(msg) {
  var dir = state.directory;
  if (!dir) {
    // The vendor picker needs the vendor list — load it once.
    api('getDirectory', {}).then(function (j) {
      state.directory = j;
      renderVendorLogin(msg);
    }).catch(function (e) {
      document.getElementById('view-vendor').innerHTML = '<div class="card"><h2>Vendor sign-in</h2><p class="muted">' + esc(e.message) + '</p></div>';
    });
    return;
  }
  var emailOk = dir.email_signin_available;
  var h = '<div class="card"><h2>Vendor sign-in</h2>';
  if (!state.loginVendor) {
    h += '<p class="muted">Pick your business, then sign in with your PIN or an emailed link.</p>';
    if (!dir.vendors.length) h += '<p class="muted">No vendors yet.</p>';
    dir.vendors.forEach(function (v) {
      h += '<div class="vcard" onclick="pickLoginVendor(\\'' + v.slug + '\\')">';
      if (v.logo_b64) h += '<img class="vlogo" src="' + v.logo_b64 + '" alt="">';
      else h += '<div class="vlogo vlogo-ph">' + esc(v.name.charAt(0)) + '</div>';
      h += '<div class="vinfo"><div class="vname">' + esc(v.name) + '</div><div class="vsub">' + esc(v.tagline || '') + '</div></div></div>';
    });
    h += '</div>';
    document.getElementById('view-vendor').innerHTML = h;
    return;
  }
  var v = state.loginVendor;
  h += '<p class="muted">Signing in as <b>' + esc(v.name) + '</b> — <a href="#" onclick="pickLoginVendor(null);return false">choose a different business</a></p>'
    + '<label>6-digit PIN<input type="password" id="vpin" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="••••••"></label>'
    + '<div class="notice' + (msg ? ' show' : '') + '" id="vlogin-notice">' + esc(msg || '') + '</div>'
    + '<button class="btn" onclick="doVendorLogin()">Sign in with PIN</button>'
    + '<h3>Email sign-in</h3>'
    + (emailOk && v.has_email
      ? '<label>Your email<input type="text" id="vemail" inputmode="email" autocomplete="email" placeholder="you@example.com"></label>'
        + '<button class="btn ghost" onclick="doMagicLink()">Email me a sign-in link</button>'
        + '<p class="muted">The link works once and expires in 15 minutes.</p>'
      : '<p class="muted">Email sign-in isn\\'t set up for this vendor yet — use your PIN.</p>')
    + '</div>';
  document.getElementById('view-vendor').innerHTML = h;
}
function pickLoginVendor(slug) {
  if (!slug) { state.loginVendor = null; renderVendorLogin(''); return; }
  var found = null;
  (state.directory ? state.directory.vendors : []).forEach(function (v) { if (v.slug === slug) found = v; });
  if (!found) { renderVendorLogin(''); return; }
  state.loginVendor = found;
  renderVendorLogin('');
}
function doVendorLogin() {
  var pin = (document.getElementById('vpin').value || '').trim();
  if (!/^\\d{6}$/.test(pin)) { note('vlogin-notice', 'Enter your 6-digit PIN.'); return; }
  var slug = state.loginVendor ? state.loginVendor.slug : null;
  if (!slug) { renderVendorLogin(''); return; }
  api('loginWithPin', { slug: slug, pin: pin }).then(function (j) {
    state.vendor = j.vendor;
    state.loginVendor = null;
    loadVendor();
  }).catch(function (e) { note('vlogin-notice', e.message); });
}
function doMagicLink() {
  var email = (document.getElementById('vemail').value || '').trim();
  if (!email || email.indexOf('@') < 0) { note('vlogin-notice', 'Enter your email address.'); return; }
  api('requestMagicLink', { email: email }).then(function (j) { note('vlogin-notice', j.message); })
    .catch(function (e) { note('vlogin-notice', e.message); });
}
function doVendorLogout() {
  api('logout', {}).then(function () { vendorSignedOut(); })
    .catch(function () { vendorSignedOut(); });
}
function vendorSignedOut() {
  state.vendor = null;
  state.loginVendor = null;
  state.profile = null;
  state.profileLogo = undefined;
  state.profileNotice = '';
  state.vendorSection = 'orders';
  renderVendorLogin('Signed out.');
}
function doChangePin() {
  var pin = (document.getElementById('newpin').value || '').trim();
  if (!/^\\d{6}$/.test(pin)) { note('pin-notice', 'The PIN must be 6 digits.'); return; }
  api('setVendorPin', { slug: state.vendor.slug, pin: pin }).then(function () {
    note('pin-notice', 'PIN updated.');
    document.getElementById('newpin').value = '';
  }).catch(function (e) { note('pin-notice', e.message); });
}
var PAY_LABELS = { awaiting_payment: 'Awaiting payment', paid: 'Paid', refunded: 'Refunded', cancelled: 'Cancelled' };
var FUL_LABELS = { received: 'Received', preparing: 'Preparing', ready: 'Ready', delivered: 'Delivered', picked_up: 'Picked up', cancelled: 'Cancelled' };
function payOf(o) { return o.payment_status || 'awaiting_payment'; }
function fulOf(o) { return o.fulfilment_status || 'received'; }
function payLabel(o) { return PAY_LABELS[payOf(o)] || payOf(o); }
function fulLabel(o) { return FUL_LABELS[fulOf(o)] || fulOf(o); }
// Filter buckets for the orders lists: workflow groups, not raw statuses.
var ORDER_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'to_pay', label: 'To pay' },
  { id: 'paid', label: 'Paid' },
  { id: 'preparing', label: 'Preparing' },
  { id: 'ready', label: 'Ready' },
  { id: 'done', label: 'Done' },
  { id: 'cancelled', label: 'Cancelled' }
];
function orderInFilter(o, f) {
  if (f === 'all') return true;
  if (f === 'to_pay') return payOf(o) === 'awaiting_payment';
  if (f === 'paid') return payOf(o) === 'paid';
  if (f === 'preparing') return fulOf(o) === 'received' || fulOf(o) === 'preparing';
  if (f === 'ready') return fulOf(o) === 'ready';
  if (f === 'done') return fulOf(o) === 'delivered' || fulOf(o) === 'picked_up';
  if (f === 'cancelled') return payOf(o) === 'cancelled' || fulOf(o) === 'cancelled';
  return true;
}
// Per-track controls for an order card: one row for payment, one for
// fulfilment. Buttons stop propagation so tapping them doesn't open
// the detail view.
function orderTrackButtons(o) {
  var h = '<div class="track"><span class="tlab">Payment</span><span class="status st-' + payOf(o) + '">' + payLabel(o) + '</span>';
  if (payOf(o) === 'awaiting_payment') h += '<button class="btn abtn" onclick="event.stopPropagation();setPayment(' + o.id + ', \\'paid\\')">Mark paid</button>';
  if (payOf(o) === 'paid') h += '<button class="btn abtn ghost" onclick="event.stopPropagation();setPayment(' + o.id + ', \\'refunded\\')">Refund</button>';
  h += '</div>';
  h += '<div class="track"><span class="tlab">Order</span><span class="status st-' + fulOf(o) + '">' + fulLabel(o) + '</span>';
  if (fulOf(o) === 'received') h += '<button class="btn abtn" onclick="event.stopPropagation();setFulfilment(' + o.id + ', \\'preparing\\')">Start preparing</button>';
  if (fulOf(o) === 'preparing') h += '<button class="btn abtn" onclick="event.stopPropagation();setFulfilment(' + o.id + ', \\'ready\\')">Mark ready</button>';
  if (fulOf(o) === 'ready') h += '<button class="btn abtn" onclick="event.stopPropagation();setFulfilment(' + o.id + ', \\'delivered\\')">Mark delivered</button><button class="btn abtn" onclick="event.stopPropagation();setFulfilment(' + o.id + ', \\'picked_up\\')">Mark picked up</button>';
  if (fulOf(o) === 'received' || fulOf(o) === 'preparing' || fulOf(o) === 'ready') h += '<button class="btn abtn ghost" onclick="event.stopPropagation();setFulfilment(' + o.id + ', \\'cancelled\\')">Cancel order</button>';
  h += '</div>';
  return h;
}
// Readable order card, shared by the vendor and admin lists: clear
// customer / order sections, a payment badge and a fulfilment badge,
// and the per-track controls.
function orderCardHtml(o, admin) {
  var h = '<div class="order" onclick="' + (admin ? 'adminShowOrderDetail(' : 'showOrderDetail(') + o.id + ')">'
    + '<div class="top"><span class="num">' + esc(o.order_number) + (o.is_example ? ' <span class="badge gold">EXAMPLE</span>' : '') + '</span>'
    + '<span><span class="status st-' + payOf(o) + '">' + payLabel(o) + '</span> <span class="status st-' + fulOf(o) + '">' + fulLabel(o) + '</span></span></div>'
    + (admin && o.vendor_name ? '<div class="muted">' + esc(o.vendor_name) + '</div>' : '')
    + '<div class="osec"><div class="olab">Customer</div><b>' + esc(o.customer_name) + '</b> · <a href="tel:' + esc(o.customer_phone.replace(/[^0-9+]/g, '')) + '" onclick="event.stopPropagation()">' + esc(o.customer_phone) + '</a>'
    + '<div>' + (o.fulfilment === 'pickup' ? 'Pickup — customer collects' : esc(o.address) + (o.postal_code ? ' · ' + esc(o.postal_code) : '')) + '</div>'
    + (o.notes ? '<div class="muted">Note: ' + esc(o.notes) + '</div>' : '') + '</div>'
    + '<div class="osec"><div class="olab">Order</div><div>' + esc(o.pack_name) + ' — ' + money(o.total_cents) + ' · ' + (o.payment_method === 'cash' ? 'Cash' : 'E-transfer') + ' · ' + (o.fulfilment === 'pickup' ? 'Pickup' : 'Delivery') + '</div>'
    + '<div class="muted">' + o.dishes.map(function (x) { return esc(x.name); }).join(', ') + '</div></div>'
    + orderTrackButtons(o)
    + '<div class="muted">' + esc(o.created_at) + ' · WhatsApp: ' + esc(waLabel(o.whatsapp_status)) + '</div>'
    + '<div class="muted" style="margin-top:6px">Tap for full details</div></div>';
  return h;
}
function setVendorSection(s) { state.vendorSection = s; state.profileNotice = ''; renderVendor(); }
function renderVendor() {
  var d = state.data;
  if (state.detailId && !state.adminDetail) { renderOrderDetail(); return; }
  var v = state.vendor;
  var h = '<div class="card"><h2>' + esc(v ? v.name : 'Vendor') + '</h2>'
    + '<p class="muted">' + (d && d.menu ? esc(d.menu.label) + ' ' + esc(d.menu.menu_date) : 'No menu published yet') + '</p>'
    + '<button class="btn ' + (d && d.vendor.ordering_paused ? '' : 'red') + '" onclick="togglePause()">' + (d && d.vendor.ordering_paused ? 'Resume ordering' : 'Pause ordering (sold out)') + '</button>'
    + '<button class="btn ghost" onclick="doVendorLogout()">Sign out</button>'
    + '<div class="seg">'
    + '<button type="button" class="' + (state.vendorSection === 'orders' ? 'sel' : '') + '" onclick="setVendorSection(\\'orders\\')">Orders</button>'
    + '<button type="button" class="' + (state.vendorSection === 'publish' ? 'sel' : '') + '" onclick="setVendorSection(\\'publish\\')">Publish menu</button>'
    + '<button type="button" class="' + (state.vendorSection === 'profile' ? 'sel' : '') + '" onclick="setVendorSection(\\'profile\\')">Profile</button>'
    + '</div></div>';
  if (state.vendorSection === 'publish') h += renderPublishForm();
  else if (state.vendorSection === 'profile') h += renderProfileForm();
  else h += renderVendorOrders();
  document.getElementById('view-vendor').innerHTML = h;
}
function renderVendorOrders() {
  var h = '<div class="card"><h2>Orders (' + state.orders.length + ')</h2>';
  ORDER_FILTERS.forEach(function (f) {
    var n = f.id === 'all' ? state.orders.length : state.orders.filter(function (o) { return orderInFilter(o, f.id); }).length;
    h += '<span class="chip' + (state.filter === f.id ? ' sel' : '') + '" onclick="setFilter(\\'' + f.id + '\\')">' + f.label + ' (' + n + ')</span>';
  });
  var list = state.orders.filter(function (o) { return orderInFilter(o, state.filter); });
  if (!list.length) h += '<p class="muted">No orders here yet.</p>';
  list.forEach(function (o) { h += orderCardHtml(o, false); });
  h += '</div>';
  return h;
}
function showOrderDetail(id) { state.detailId = id; state.confirmDeleteId = null; renderVendor(); }
function closeDetail() {
  state.detailId = null;
  if (state.adminDetail) { state.adminDetail = false; renderAdmin(); return; }
  renderVendor();
}
function deleteExample(id) {
  if (state.confirmDeleteId !== id) { state.confirmDeleteId = id; renderVendor(); return; }
  state.confirmDeleteId = null;
  api('deleteOrder', { order_id: id }).then(function () { state.detailId = null; loadVendor(); })
    .catch(function (e) { alert(e.message); });
}
function renderOrderDetail() {
  var o = null;
  var list = state.adminDetail ? state.admin.orders : state.orders;
  list.forEach(function (x) { if (x.id === state.detailId) o = x; });
  if (!o) { state.detailId = null; if (state.adminDetail) { state.adminDetail = false; renderAdmin(); } else { renderVendor(); } return; }
  var v = state.data ? state.data.vendor : null;
  var pickupPlace = (v && v.delivery_center) ? esc(v.delivery_center) : (o.vendor_name ? esc(o.vendor_name) : 'the vendor');
  var h = '<div class="card"><button class="btn small ghost" onclick="closeDetail()">← Back to orders</button>'
    + '<h2 style="margin-top:12px">' + esc(o.order_number) + (o.is_example ? ' <span class="badge gold">EXAMPLE</span>' : '') + '</h2>'
    + (o.vendor_name ? '<p class="muted">' + esc(o.vendor_name) + '</p>' : '')
    + '<p><span class="status st-' + payOf(o) + '">' + payLabel(o) + '</span> <span class="status st-' + fulOf(o) + '">' + fulLabel(o) + '</span></p>'
    + '<p class="detail-line"><b>Customer</b><br>' + esc(o.customer_name) + '<br><a href="tel:' + esc(o.customer_phone.replace(/[^0-9+]/g, '')) + '">' + esc(o.customer_phone) + '</a></p>'
    + '<p class="detail-line"><b>' + (o.fulfilment === 'pickup' ? 'Pickup' : 'Delivery') + '</b><br>' + (o.fulfilment === 'pickup' ? 'Customer collects from ' + pickupPlace : esc(o.address) + (o.postal_code ? '<br>' + esc(o.postal_code) : '')) + '</p>'
    + '<p class="detail-line"><b>Payment</b><br>' + (o.payment_method === 'cash' ? 'Cash — pay on delivery/pickup' : 'E-transfer') + ' · ' + money(o.total_cents) + '</p>'
    + (o.notes ? '<p class="detail-line"><b>Notes</b><br>' + esc(o.notes) + '</p>' : '')
    + '<p class="detail-line"><b>Order</b><br>' + esc(o.pack_name) + ' — ' + money(o.total_cents) + '<br><span class="muted">' + o.dishes.map(function (x) { return esc(x.name) + ' (' + esc(x.category) + ')'; }).join(', ') + '</span></p>'
    + '<p class="detail-line"><b>Placed</b><br>' + esc(o.created_at) + '</p>'
    + '<p class="detail-line"><b>WhatsApp</b><br>' + esc(waLabel(o.whatsapp_status)) + (o.whatsapp_message_id ? ' · ' + esc(o.whatsapp_message_id) : '') + '</p>'
    + (o.is_example ? '<p class="muted">Example order — shows what a real order looks like. Delete it when you no longer need it.</p>' : '')
    + orderTrackButtons(o);
  if (o.is_example && !state.adminDetail) h += '<button class="btn small red" onclick="deleteExample(' + o.id + ')">' + (state.confirmDeleteId === o.id ? 'Tap again to delete this example' : 'Delete example order') + '</button>';
  h += '</div>';
  document.getElementById(state.adminDetail ? 'view-admin' : 'view-vendor').innerHTML = h;
}
function ensurePub() {
  if (state.pub) return;
  var d = state.data;
  if (d && d.menu) {
    // Start from this week's menu — vendors mostly repeat the same
    // curries and swap one or two, so editing beats retyping.
    state.pub = {
      label: d.menu.label, date: '', deadline: '', imageB64: null, imageName: '',
      dishes: d.dishes.map(function (x) { return { name: x.name, price: x.price_cents == null ? '' : (x.price_cents / 100).toFixed(2), category: x.category, halal: x.is_halal }; }),
      packs: d.packs.map(function (p) { return { name: p.name, price: (p.price_cents / 100).toFixed(2), dish_count: p.dish_count, freebies: p.freebies }; })
    };
  } else {
    state.pub = {
      label: '', date: '', deadline: '', imageB64: null, imageName: '',
      dishes: [{ name: '', price: '', category: 'curry', halal: false }, { name: '', price: '', category: 'curry', halal: false }, { name: '', price: '', category: 'curry', halal: false }],
      packs: [{ name: '', price: '', dish_count: 5, freebies: '' }]
    };
  }
}
function pubSet(field, v) { ensurePub(); state.pub[field] = v; }
function pubDishSet(i, field, v) { state.pub.dishes[i][field] = v; }
function pubPackSet(i, field, v) { state.pub.packs[i][field] = v; }
function pubAddDish() { ensurePub(); state.pub.dishes.push({ name: '', price: '', category: 'curry', halal: false }); renderVendor(); }
function pubRemoveDish(i) { state.pub.dishes.splice(i, 1); renderVendor(); }
function pubAddPack() { ensurePub(); state.pub.packs.push({ name: '', price: '', dish_count: 5, freebies: '' }); renderVendor(); }
function pubRemovePack(i) { state.pub.packs.splice(i, 1); renderVendor(); }
function pubRemoveImage() { state.pub.imageB64 = null; state.pub.imageName = ''; renderVendor(); }
function onFlyerFile(input) {
  var f = input.files && input.files[0];
  if (!f) return;
  ensurePub();
  var reader = new FileReader();
  reader.onload = function (e) {
    var img = new Image();
    img.onload = function () {
      // Shrink on the phone before uploading: max 800px wide, JPEG 0.8.
      var w = img.width, h = img.height, max = 800;
      if (w > max) { h = Math.round(h * max / w); w = max; }
      var c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      state.pub.imageB64 = c.toDataURL('image/jpeg', 0.8);
      state.pub.imageName = f.name;
      renderVendor();
    };
    img.onerror = function () { note('pub-notice', 'That file is not a readable image.'); };
    img.src = e.target.result;
  };
  reader.readAsDataURL(f);
}
function renderPublishForm() {
  ensurePub();
  var d = state.data, p = state.pub;
  var h = '<div class="card"><details' + (state.pubOpen ? ' open' : '') + ' ontoggle="state.pubOpen=this.open"><summary><b>Publish next week\\'s menu</b></summary>';
  if (d && d.menu && d.menu.image_b64) h += '<p class="muted">Current menu flyer:</p><img class="flyer-preview" src="' + d.menu.image_b64 + '" alt="Current menu flyer">';
  h += '<label>Label<input type="text" placeholder="Friday Special" value="' + esc(p.label) + '" oninput="pubSet(\\'label\\', this.value)"></label>'
    + '<label>Menu date<input type="date" value="' + esc(p.date) + '" onchange="pubSet(\\'date\\', this.value)"></label>'
    + '<label>Order deadline<input type="datetime-local" value="' + esc(p.deadline) + '" onchange="pubSet(\\'deadline\\', this.value)"></label>'
    + '<label>Menu flyer photo (optional)<input type="file" accept="image/*" onchange="onFlyerFile(this)"></label>'
    + '<p class="muted">The flyer photo from your WhatsApp post — it shows at the top of the customer page. The photo is shrunk on your phone before uploading.</p>';
  if (p.imageB64) h += '<img class="flyer-preview" src="' + p.imageB64 + '" alt="New flyer preview"><button type="button" class="btn small ghost" onclick="pubRemoveImage()">Remove photo</button>';
  h += '<h3>Dishes</h3>';
  p.dishes.forEach(function (x, i) {
    h += '<div class="form-row">'
      + '<input type="text" placeholder="Dish name" value="' + esc(x.name) + '" oninput="pubDishSet(' + i + ', \\'name\\', this.value)">'
      + '<div class="rowline"><input type="text" inputmode="decimal" placeholder="Price $ — blank = included" value="' + esc(x.price) + '" oninput="pubDishSet(' + i + ', \\'price\\', this.value)">'
      + '<select onchange="pubDishSet(' + i + ', \\'category\\', this.value)">'
      + '<option value="curry"' + (x.category === 'curry' ? ' selected' : '') + '>Curry</option>'
      + '<option value="extra"' + (x.category === 'extra' ? ' selected' : '') + '>Extra</option></select></div>'
      + '<div class="rowline"><label class="check"><input type="checkbox"' + (x.halal ? ' checked' : '') + ' onchange="pubDishSet(' + i + ', \\'halal\\', this.checked)"> Halal</label>'
      + '<button type="button" class="btn small ghost" onclick="pubRemoveDish(' + i + ')">Remove</button></div>'
      + '</div>';
  });
  h += '<button type="button" class="btn ghost" onclick="pubAddDish()">+ Add a dish</button>';
  h += '<h3>Packs</h3>';
  p.packs.forEach(function (x, i) {
    h += '<div class="form-row">'
      + '<input type="text" placeholder="Pack name" value="' + esc(x.name) + '" oninput="pubPackSet(' + i + ', \\'name\\', this.value)">'
      + '<div class="rowline"><input type="text" inputmode="decimal" placeholder="Price $" value="' + esc(x.price) + '" oninput="pubPackSet(' + i + ', \\'price\\', this.value)">'
      + '<input type="number" min="1" placeholder="Dishes to pick" value="' + esc(x.dish_count) + '" oninput="pubPackSet(' + i + ', \\'dish_count\\', this.value)"></div>'
      + '<input type="text" placeholder="Freebies, e.g. Free Papadam &amp; Moru Chilly" value="' + esc(x.freebies) + '" oninput="pubPackSet(' + i + ', \\'freebies\\', this.value)">'
      + '<div class="rowline"><button type="button" class="btn small ghost" onclick="pubRemovePack(' + i + ')">Remove pack</button></div>'
      + '</div>';
  });
  h += '<button type="button" class="btn ghost" onclick="pubAddPack()">+ Add a pack</button>'
    + '<div class="notice" id="pub-notice"></div>'
    + '<button class="btn" onclick="publishMenu()">Publish menu</button>'
    + '<p class="muted">Publishing archives the current menu. Orders already placed keep working.</p>'
    + '</details></div>';
  return h;
}
function setFilter(f) { state.filter = f; renderVendor(); }
function afterOrderChange() {
  // Refresh whichever list the change came from, and re-render the
  // detail view if one is open.
  if (state.adminDetail) { loadAdminOrders(); } else { loadVendor(); }
}
function setPayment(id, status) {
  api('updateOrderStatus', { order_id: id, payment_status: status }).then(function () { afterOrderChange(); })
    .catch(function (e) { alert(e.message); });
}
function setFulfilment(id, status) {
  api('updateOrderStatus', { order_id: id, fulfilment_status: status }).then(function () { afterOrderChange(); })
    .catch(function (e) { alert(e.message); });
}
function togglePause() {
  var paused = !(state.data && state.data.vendor.ordering_paused);
  api('setOrderingPaused', { slug: state.vendor.slug, paused: paused }).then(function () {
    loadVendor();
  }).catch(function (e) { alert(e.message); });
}
// ---------- Vendor profile ----------
function renderProfileForm() {
  var p = state.profile;
  if (!p) {
    api('getMyVendor', { slug: state.vendor.slug }).then(function (j) {
      state.profile = j.vendor;
      renderVendor();
    }).catch(function (e) {
      document.getElementById('view-vendor').innerHTML = '<div class="card"><h2>Profile</h2><p class="muted">' + esc(e.message) + '</p></div>';
    });
    return '<div class="card"><h2>Profile</h2><p class="muted">Loading…</p></div>';
  }
  var logo = state.profileLogo !== undefined ? state.profileLogo : (p.logo_b64 || '');
  var h = '<div class="card"><h2>Profile</h2><p class="muted">What customers see on your ordering page and in the vendor list.</p>'
    + '<div class="notice' + (state.profileNotice ? ' show' : '') + '" id="prof-notice">' + esc(state.profileNotice || '') + '</div>';
  if (logo) h += '<img class="vlogo vlogo-lg" src="' + logo + '" alt="Your logo">';
  h += '<label>Logo (optional)<input type="file" accept="image/*" onchange="onLogoFile(this)"></label>'
    + '<p class="muted">Shown on your ordering page and in the vendor list. The photo is shrunk on your phone before uploading.</p>';
  if (logo) h += '<button type="button" class="btn small ghost" onclick="removeLogo()">Remove logo</button>';
  h += '<label>Business name<input type="text" value="' + esc(p.name) + '" oninput="profSet(\\'name\\', this.value)"></label>'
    + '<label>Tagline<input type="text" value="' + esc(p.tagline || '') + '" oninput="profSet(\\'tagline\\', this.value)"></label>'
    + '<label>Phone<input type="tel" value="' + esc(p.phone || '') + '" oninput="profSet(\\'phone\\', this.value)"></label>'
    + '<label>Email (for magic-link sign-in)<input type="text" inputmode="email" value="' + esc(p.email || '') + '" oninput="profSet(\\'email\\', this.value)"></label>'
    + '<label>E-transfer email<input type="text" inputmode="email" value="' + esc(p.etransfer_email || '') + '" oninput="profSet(\\'etransfer_email\\', this.value)"></label>'
    + '<label>Delivery area / notes<input type="text" value="' + esc(p.delivery_area || '') + '" oninput="profSet(\\'delivery_area\\', this.value)"></label>'
    + '<label>Pickup / delivery centre<input type="text" value="' + esc(p.delivery_center || '') + '" oninput="profSet(\\'delivery_center\\', this.value)"></label>'
    + '<label>Delivery radius (km)<input type="number" min="0" value="' + (p.delivery_radius_km == null ? '' : esc(p.delivery_radius_km)) + '" oninput="profSet(\\'delivery_radius_km\\', this.value)"></label>'
    + '<button class="btn" onclick="saveProfile()">Save profile</button>'
    + '</div>';
  var url = 'https://food.prishanfernando.com/?vendor=' + p.slug;
  h += '<div class="card"><h2>Share your ordering link</h2><p class="muted">Customers open this link to order from you.</p>'
    + '<div class="share-row"><input type="text" readonly value="' + esc(url) + '" id="share-url"><button class="btn small" onclick="copyShareLink()">Copy</button></div>'
    + '<div class="notice" id="share-notice"></div></div>';
  h += '<div class="card"><h2>Change my PIN</h2>'
    + '<label>New 6-digit PIN<input type="password" id="newpin" inputmode="numeric" pattern="[0-9]*" maxlength="6" placeholder="••••••"></label>'
    + '<div class="notice" id="pin-notice"></div>'
    + '<button class="btn" onclick="doChangePin()">Update PIN</button></div>';
  return h;
}
function profSet(field, v) { if (state.profile) state.profile[field] = v; }
function saveProfile() {
  var p = state.profile;
  if (!p) return;
  var args = {
    slug: state.vendor.slug,
    name: (p.name || '').trim(),
    tagline: p.tagline || '',
    phone: p.phone || '',
    email: p.email || '',
    etransfer_email: p.etransfer_email || '',
    delivery_area: p.delivery_area || '',
    delivery_center: p.delivery_center || ''
  };
  if (p.delivery_radius_km !== '' && p.delivery_radius_km != null) {
    var r = parseInt(p.delivery_radius_km, 10);
    if (!isNaN(r)) args.delivery_radius_km = r;
  }
  if (state.profileLogo !== undefined) args.logo_b64 = state.profileLogo;
  api('updateVendorProfile', args).then(function (j) {
    state.profile = j.vendor;
    state.profileLogo = undefined;
    state.profileNotice = 'Profile saved.';
    loadVendor();
  }).catch(function (e) { note('prof-notice', e.message); });
}
function onLogoFile(input) {
  var f = input.files && input.files[0];
  if (!f) return;
  var reader = new FileReader();
  reader.onload = function (e) {
    var img = new Image();
    img.onload = function () {
      // Logos are small: max 400px wide, JPEG 0.75.
      var w = img.width, h = img.height, max = 400;
      if (w > max) { h = Math.round(h * max / w); w = max; }
      var c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      state.profileLogo = c.toDataURL('image/jpeg', 0.75);
      renderVendor();
    };
    img.onerror = function () { note('prof-notice', 'That file is not a readable image.'); };
    img.src = e.target.result;
  };
  reader.readAsDataURL(f);
}
function removeLogo() { state.profileLogo = ''; renderVendor(); }
function copyShareLink() {
  var el = document.getElementById('share-url');
  var done = function () { note('share-notice', 'Link copied.'); };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(el.value).then(done, function () { el.select(); document.execCommand('copy'); done(); });
  } else { el.select(); document.execCommand('copy'); done(); }
}
function publishMenu() {
  ensurePub();
  var p = state.pub;
  var badPrice = null;
  var dishes = [];
  p.dishes.forEach(function (d) {
    var name = (d.name || '').trim();
    if (!name) return;
    var cents = null;
    if (d.price !== '' && d.price !== undefined && d.price !== null) {
      var v = parseFloat(d.price);
      if (isNaN(v) || v < 0) { badPrice = name; return; }
      cents = Math.round(v * 100);
    }
    dishes.push({ name: name, detail: '', category: d.category || 'curry', is_halal: !!d.halal, price_cents: cents });
  });
  var packs = [];
  p.packs.forEach(function (x) {
    var name = (x.name || '').trim();
    if (!name) return;
    var v = parseFloat(x.price);
    if (x.price === '' || x.price === undefined || isNaN(v) || v < 0) { badPrice = name; return; }
    var n = parseInt(x.dish_count, 10);
    if (isNaN(n) || n < 1) { badPrice = name; return; }
    packs.push({ name: name, dish_count: n, price_cents: Math.round(v * 100), freebies: (x.freebies || '').trim() });
  });
  if (badPrice) { note('pub-notice', 'Check the price for ' + badPrice + ' — use a number like 12.50, or leave it blank for dishes included in a pack.'); return; }
  if (!p.label || !p.date || !p.deadline || !dishes.length || !packs.length) { note('pub-notice', 'Fill in the label, date, deadline, at least one dish and one pack.'); return; }
  var deadlineAt = p.deadline.length === 16 ? p.deadline + ':00-07:00' : p.deadline;
  var args = { slug: state.vendor.slug, label: p.label.trim(), menu_date: p.date, deadline_at: deadlineAt, dishes: dishes, packs: packs };
  if (p.imageB64) args.image_b64 = p.imageB64;
  api('publishMenu', args)
    .then(function () { state.pub = null; loadVendor(); })
    .catch(function (e) { note('pub-notice', e.message); });
}

    // ---------- Super-admin ----------
function loadAdmin() {
  api('adminListVendors', {}).then(function (j) {
    state.admin.loggedIn = true;
    state.admin.vendors = j.vendors;
    loadAdminOrders();
    loadAdminAudit();
  }).catch(function () {
    state.admin.loggedIn = false;
    renderAdmin();
  });
}
function loadAdminOrders() {
  api('adminListOrders', {}).then(function (j) {
    state.admin.orders = j.orders;
    renderAdmin();
  }).catch(function () { renderAdmin(); });
}
function loadAdminAudit() {
  api('adminListAuditLog', { limit: 20 }).then(function (j) {
    state.admin.audit = j.entries;
    renderAdmin();
  }).catch(function () { renderAdmin(); });
}
function doAdminLogin() {
  var pin = (document.getElementById('apin').value || '').trim();
  if (!pin) { note('admin-notice', 'Enter the admin PIN.'); return; }
  api('adminLogin', { pin: pin }).then(function () { loadAdmin(); })
    .catch(function (e) { note('admin-notice', e.message); });
}
function doAdminLogout() {
  api('adminLogout', {}).then(function () { state.admin.loggedIn = false; renderAdmin(); })
    .catch(function () { state.admin.loggedIn = false; renderAdmin(); });
}
function renderAdmin() {
  var el = document.getElementById('view-admin');
  var a = state.admin;
  if (state.detailId && a.loggedIn && state.adminDetail) { renderOrderDetail(); return; }
  if (!state.data) { el.innerHTML = '<div class="card"><h2>Admin</h2><p class="muted">Loading…</p></div>'; return; }
  if (!a.loggedIn) {
    var setup = state.data.admin_setup;
    var h = '<div class="card"><h2>Admin</h2>';
    if (!setup) {
      h += '<p class="muted">Admin access isn\\'t set up yet.</p>'
        + '<p class="muted">Set the ADMIN_PIN secret in the Cloudflare dashboard to enable the admin page.</p>';
    } else {
      h += '<p class="muted">Prishan only — enter the admin PIN.</p>'
        + '<label>Admin PIN<input type="password" id="apin" inputmode="numeric" autocomplete="current-password"></label>'
        + '<div class="notice" id="admin-notice"></div>'
        + '<button class="btn" onclick="doAdminLogin()">Sign in</button>';
    }
    h += '</div>';
    el.innerHTML = h;
    return;
  }
  var h = '<div class="card"><h2>Admin</h2><p class="muted">All vendors, all orders.</p>'
    + '<button class="btn ghost" onclick="doAdminLogout()">Sign out</button></div>';
  h += '<div class="card"><h2>Vendors (' + a.vendors.length + ')</h2>'
    + '<div class="notice' + (a.notice ? ' show' : '') + '" id="admin-notice">' + esc(a.notice || '') + '</div>';
  a.vendors.forEach(function (v) {
    h += '<div class="form-row"><b>' + esc(v.name) + '</b> <span class="vsub">' + esc(v.slug) + '</span>'
      + ' <span class="status ' + (v.active ? 'st-delivered' : 'st-cancelled') + '">' + (v.active ? 'active' : 'deactivated') + '</span>'
      + (v.ordering_paused ? ' <span class="status st-ready">paused</span>' : '')
      + (v.has_pin ? '' : ' <span class="status st-cancelled">no PIN</span>')
      + '<div class="vsub">' + esc(v.phone || '') + (v.email ? ' · ' + esc(v.email) : '') + '</div>'
      + '<div class="vsub">' + esc(v.delivery_area || '') + '</div>'
      + '<div class="rowline">'
      + '<button class="btn small ghost" onclick="adminToggleEdit(' + v.id + ')">' + (a.editingId === v.id ? 'Cancel edit' : 'Edit') + '</button>'
      + '<button class="btn small ghost" onclick="adminTogglePin(' + v.id + ')">Set PIN</button>'
      + '<button class="btn small ghost" onclick="adminTogglePause(' + v.id + ')">' + (v.ordering_paused ? 'Resume' : 'Pause') + '</button>'
      + '<button class="btn small ' + (v.active ? 'red' : '') + '" onclick="adminToggleActive(' + v.id + ')">' + (v.active ? 'Deactivate' : 'Reactivate') + '</button>'
      + '</div>';
    if (a.editingId === v.id) h += adminEditFormHtml(v);
    if (a.pinForId === v.id) {
      h += '<label>New 6-digit PIN for ' + esc(v.name) + '<input type="text" id="apin-' + v.id + '" inputmode="numeric" pattern="[0-9]*" maxlength="6" placeholder="••••••"></label>'
        + '<button class="btn small" onclick="adminDoSetPin(' + v.id + ')">Save PIN</button>';
    }
    h += '</div>';
  });
  h += '<button class="btn ghost" onclick="adminToggleAdd()">' + (a.showAdd ? 'Cancel' : '+ Add a vendor') + '</button>';
  if (a.showAdd) h += adminAddFormHtml();
  h += '</div>';
  h += '<div class="card"><h2>All orders (' + a.orders.length + ')</h2>';
  ORDER_FILTERS.forEach(function (f) {
    var n = f.id === 'all' ? a.orders.length : a.orders.filter(function (o) { return orderInFilter(o, f.id); }).length;
    h += '<span class="chip' + (a.filter === f.id ? ' sel' : '') + '" onclick="adminSetFilter(\\'' + f.id + '\\')">' + f.label + ' (' + n + ')</span>';
  });
  var list = a.orders.filter(function (o) { return orderInFilter(o, a.filter); });
  if (!list.length) h += '<p class="muted">No orders here yet.</p>';
  list.forEach(function (o) { h += orderCardHtml(o, true); });
  h += '</div>';
  h += '<div class="card"><h2>Recent admin activity</h2><div class="audit">';
  if (!a.audit.length) h += '<p class="muted">No admin actions yet.</p>';
  a.audit.forEach(function (e) {
    h += '<div class="a-row"><span class="a-act">' + esc(e.action.replace(/_/g, ' ')) + '</span> <span class="a-who">· ' + esc(e.actor) + ' · ' + esc(e.created_at) + '</span>'
      + (e.target_type ? '<br><span class="vsub">' + esc(e.target_type) + (e.target_id != null ? ' #' + e.target_id : '') + (e.details && e.details.slug ? ' · ' + esc(e.details.slug) : '') + (e.details && e.details.fields ? ' · ' + esc(e.details.fields.join(', ')) : '') + '</span>' : '')
      + '</div>';
  });
  h += '</div></div>';
  el.innerHTML = h;
}
function adminAddSet(field, v) { state.admin.add[field] = v; }
function adminAddFormHtml() {
  var a = state.admin.add;
  return '<div class="form-row">'
    + '<label>Name<input type="text" placeholder="Grandma Menu" value="' + esc(a.name || '') + '" oninput="adminAddSet(\\'name\\', this.value)"></label>'
    + '<label>Slug<input type="text" placeholder="grandma-menu" value="' + esc(a.slug || '') + '" oninput="adminAddSet(\\'slug\\', this.value)"></label>'
    + '<label>Phone<input type="tel" value="' + esc(a.phone || '') + '" oninput="adminAddSet(\\'phone\\', this.value)"></label>'
    + '<label>Email<input type="text" inputmode="email" value="' + esc(a.email || '') + '" oninput="adminAddSet(\\'email\\', this.value)"></label>'
    + '<label>Delivery area<input type="text" placeholder="Delta, Vancouver, Surrey…" value="' + esc(a.delivery_area || '') + '" oninput="adminAddSet(\\'delivery_area\\', this.value)"></label>'
    + '<label>E-transfer email<input type="text" inputmode="email" value="' + esc(a.etransfer_email || '') + '" oninput="adminAddSet(\\'etransfer_email\\', this.value)"></label>'
    + '<label>Tagline<input type="text" value="' + esc(a.tagline || '') + '" oninput="adminAddSet(\\'tagline\\', this.value)"></label>'
    + '<button class="btn" onclick="adminDoAddVendor()">Add vendor</button></div>';
}
function adminToggleAdd() { state.admin.showAdd = !state.admin.showAdd; state.admin.notice = ''; renderAdmin(); }
function adminDoAddVendor() {
  var a = state.admin.add;
  if (!a.name || !a.slug) { state.admin.notice = 'Name and slug are required.'; renderAdmin(); return; }
  api('adminAddVendor', { name: a.name, slug: a.slug, phone: a.phone || '', email: a.email || '', delivery_area: a.delivery_area || '', etransfer_email: a.etransfer_email || '', tagline: a.tagline || '' })
    .then(function () { state.admin.showAdd = false; state.admin.add = {}; state.admin.notice = ''; loadAdmin(); })
    .catch(function (e) { state.admin.notice = e.message; renderAdmin(); });
}
function adminToggleEdit(id) {
  var a = state.admin;
  if (a.editingId === id) { a.editingId = null; renderAdmin(); return; }
  var v = null;
  a.vendors.forEach(function (x) { if (x.id === id) v = x; });
  if (!v) return;
  a.edit[id] = { name: v.name, slug: v.slug, phone: v.phone || '', email: v.email || '', delivery_area: v.delivery_area || '', delivery_radius_km: v.delivery_radius_km, delivery_center: v.delivery_center || '', etransfer_email: v.etransfer_email || '', tagline: v.tagline || '' };
  a.editingId = id;
  renderAdmin();
}
function adminEditSet(id, field, v) { state.admin.edit[id][field] = v; }
function adminEditFormHtml(v) {
  var e = state.admin.edit[v.id];
  return '<div class="form-row">'
    + '<label>Name<input type="text" value="' + esc(e.name) + '" oninput="adminEditSet(' + v.id + ', \\'name\\', this.value)"></label>'
    + '<label>Slug<input type="text" value="' + esc(e.slug) + '" oninput="adminEditSet(' + v.id + ', \\'slug\\', this.value)"></label>'
    + '<label>Phone<input type="tel" value="' + esc(e.phone) + '" oninput="adminEditSet(' + v.id + ', \\'phone\\', this.value)"></label>'
    + '<label>Email<input type="text" inputmode="email" value="' + esc(e.email) + '" oninput="adminEditSet(' + v.id + ', \\'email\\', this.value)"></label>'
    + '<label>Delivery area<input type="text" value="' + esc(e.delivery_area) + '" oninput="adminEditSet(' + v.id + ', \\'delivery_area\\', this.value)"></label>'
    + '<label>E-transfer email<input type="text" inputmode="email" value="' + esc(e.etransfer_email) + '" oninput="adminEditSet(' + v.id + ', \\'etransfer_email\\', this.value)"></label>'
    + '<label>Tagline<input type="text" value="' + esc(e.tagline) + '" oninput="adminEditSet(' + v.id + ', \\'tagline\\', this.value)"></label>'
    + '<button class="btn small" onclick="adminDoSaveEdit(' + v.id + ')">Save changes</button></div>';
}
function adminDoSaveEdit(id) {
  var a = state.admin;
  var v = null;
  a.vendors.forEach(function (x) { if (x.id === id) v = x; });
  if (!v) return;
  var e = a.edit[id];
  var args = { vendor_id: id };
  var changed = false;
  ['name', 'slug', 'phone', 'email', 'delivery_area', 'delivery_center', 'etransfer_email', 'tagline'].forEach(function (f) {
    var orig = v[f] || '';
    if ((e[f] || '') !== orig) { args[f] = e[f]; changed = true; }
  });
  if (!changed) { a.editingId = null; renderAdmin(); return; }
  api('adminUpdateVendor', args).then(function () { a.editingId = null; a.notice = ''; loadAdmin(); })
    .catch(function (err) { a.notice = err.message; renderAdmin(); });
}
function adminTogglePin(id) {
  var a = state.admin;
  a.pinForId = a.pinForId === id ? null : id;
  renderAdmin();
}
function adminDoSetPin(id) {
  var v = null;
  state.admin.vendors.forEach(function (x) { if (x.id === id) v = x; });
  if (!v) return;
  var pin = (document.getElementById('apin-' + id).value || '').trim();
  if (!/^\\d{6}$/.test(pin)) { state.admin.notice = 'The PIN must be 6 digits.'; renderAdmin(); return; }
  api('setVendorPin', { slug: v.slug, pin: pin }).then(function () {
    state.admin.pinForId = null; state.admin.notice = 'PIN set for ' + v.name + '.';
    loadAdmin();
  }).catch(function (e) { state.admin.notice = e.message; renderAdmin(); });
}
function adminTogglePause(id) {
  var v = null;
  state.admin.vendors.forEach(function (x) { if (x.id === id) v = x; });
  if (!v) return;
  api('setOrderingPaused', { slug: v.slug, paused: !v.ordering_paused }).then(function () { loadAdmin(); })
    .catch(function (e) { state.admin.notice = e.message; renderAdmin(); });
}
function adminToggleActive(id) {
  var v = null;
  state.admin.vendors.forEach(function (x) { if (x.id === id) v = x; });
  if (!v) return;
  api('adminSetVendorActive', { vendor_id: id, active: !v.active }).then(function () { loadAdmin(); })
    .catch(function (e) { state.admin.notice = e.message; renderAdmin(); });
}
function adminSetFilter(f) { state.admin.filter = f; renderAdmin(); }
function adminShowOrderDetail(id) { state.detailId = id; state.adminDetail = true; renderAdmin(); }
load();
</script>
</body>
</html>`;
}

// ---------- Worker entry ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const db = env.DB;

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      return new Response(pageHtml(), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    // Admin is reachable ONLY at /admin (no Admin tab, no footer link).
    // The client JS routes straight to the admin login on this path.
    if (request.method === "GET" && (url.pathname === "/admin" || url.pathname === "/admin/")) {
      return new Response(pageHtml(), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }

    if (request.method === "GET" && url.pathname === "/flyer.jpg") {
      if (!FLYER_B64 || FLYER_B64.length < 100) {
        return new Response("Flyer not embedded", { status: 404 });
      }
      const bytes = Uint8Array.from(atob(FLYER_B64), (c) => c.charCodeAt(0));
      return new Response(bytes, {
        headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=86400" },
      });
    }

    if (request.method === "POST" && url.pathname === "/actions") {
      try {
        const body = await request.json();
        const auth = {
          vendor: await vendorSessionAuth(request, db),
          admin: await adminSessionAuth(request, db),
          mcp: false,
        };
        const result = await callAction(db, body.action, body.args, env, auth);
        if (result instanceof Response) return result;
        return okJson(result);
      } catch (e) {
        const status = e && typeof e === "object" && "status" in e ? e.status : 400;
        return errJson(e instanceof Error ? e.message : "Action failed", status);
      }
    }

    if (url.pathname === "/mcp") {
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405 });
      }
      return handleMcp(request, {
        callAction: (a, args) =>
          callAction(db, a, args, env, { vendor: null, admin: null, mcp: true }),
        token: env.MCP_TOKEN,
      });
    }

    return new Response("Not found", { status: 404 });
  },
};
