// Sri Lankan Food Ordering — Cloudflare Worker (single file, no dependencies).
//
// One ordering page per vendor. Customers browse the week's menu, build a
// pack (pick exactly N curries), check delivery, and order with e-transfer.
// Vendors see orders on their phone and tap through
// awaiting_payment -> confirmed -> ready -> delivered.
// A second vendor (e.g. Grandma Menu) is just another row in `vendors`.
//
// API: POST /actions { action, args }  (same contract as the other
// prishanfernando.com apps). MCP: POST /mcp (Streamable HTTP, MCP
// protocol 2025-03-26, Bearer <redacted>). Static: GET / serves the SPA,
// GET /flyer.jpg serves the Ambula menu flyer.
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
  confirms delivery on the order.
- Payment is by e-transfer: the customer sends it to the vendor's email
  with the order number in the message. The order stays "awaiting payment"
  until the vendor taps to confirm the transfer arrived.

## Vendor workflow

1. Publish the week's menu (label, date, deadline, dishes, packs) — or
   send the flyer and have it set up for you.
2. Orders arrive in the Vendor view with customer name, pack, dishes
   picked, address and phone.
3. Confirm payment when the e-transfer lands, mark ready, mark delivered.
4. Pause ordering with one tap when sold out.

## MCP tools

list_vendors, get_menu, place_order, list_orders, update_order_status,
publish_menu, pause_ordering, get_guide. The guide is also the resource
food-ordering://guide. Every /mcp request needs
Authorization: Bearer <MCP_TOKEN>.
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

const ORDER_STATUSES = ["awaiting_payment", "confirmed", "ready", "delivered", "cancelled"];

// Allowed status moves. Anything else is rejected.
const ALLOWED_MOVES = {
  awaiting_payment: ["confirmed", "cancelled"],
  confirmed: ["ready", "cancelled"],
  ready: ["delivered"],
  delivered: [],
  cancelled: [],
};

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

async function getVendorPage(db, args) {
  const slug = reqStr(args.slug, "slug", 100);
  const vendor = await getVendorBySlug(db, slug);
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
      ordering_paused: Boolean(vendor.ordering_paused),
    },
    menu: menu
      ? {
          id: menu.id,
          label: menu.label,
          menu_date: menu.menu_date,
          deadline_at: menu.deadline_at,
          status: menu.status,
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
  };
}

async function listVendors(db) {
  const rows = await qAll(db, "SELECT * FROM vendors ORDER BY id");
  return {
    vendors: rows.map((v) => ({
      id: v.id,
      slug: v.slug,
      name: v.name,
      tagline: v.tagline,
      phone: v.phone,
      delivery_area: v.delivery_area,
      ordering_paused: Boolean(v.ordering_paused),
    })),
  };
}

async function placeOrder(db, args) {
  const slug = reqStr(args.slug, "slug", 100);
  const vendor = await getVendorBySlug(db, slug);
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
  const customerName = reqStr(args.customer_name, "customer_name", 200);
  const customerPhone = reqStr(args.customer_phone, "customer_phone", 50);
  const address = reqStr(args.address, "address", 500);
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

  const zone = inDeliveryZone(postalCode);
  const totalCents = pack.price_cents; // extras are price on request
  const info = await qRun(
    db,
    `INSERT INTO orders
       (order_number, vendor_id, menu_id, pack_id, customer_name, customer_phone,
        address, postal_code, notes, delivery_in_zone, total_cents, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_payment')`,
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
  return {
    order: {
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
      dishes: [
        ...dishes.map((d) => ({ name: d.name, category: "curry" })),
        ...extras.map((d) => ({ name: d.name, category: "extra" })),
      ],
    },
    etransfer_email: vendor.etransfer_email,
    etransfer_is_placeholder: vendor.etransfer_email.endsWith("@example.com"),
    payment_note:
      "Send the e-transfer to the email above with the order number in the message. The vendor confirms your order once the transfer arrives.",
  };
}

async function listOrders(db, args) {
  const slug = reqStr(args.slug, "slug", 100);
  const vendor = await getVendorBySlug(db, slug);
  const status = args.status === undefined || args.status === null ? null : reqStr(args.status, "status", 50);
  if (status !== null && !ORDER_STATUSES.includes(status)) {
    throw new Error(`Unknown status: ${status}`);
  }
  const rows = status
    ? await qAll(
        db,
        `SELECT o.*, p.name AS pack_name FROM orders o
         JOIN packs p ON p.id = o.pack_id
         WHERE o.vendor_id = ? AND o.status = ? ORDER BY o.id DESC`,
        [vendor.id, status],
      )
    : await qAll(
        db,
        `SELECT o.*, p.name AS pack_name FROM orders o
         JOIN packs p ON p.id = o.pack_id
         WHERE o.vendor_id = ? ORDER BY o.id DESC`,
        [vendor.id],
      );
  const orders = [];
  for (const r of rows) {
    const o = rowToOrder(r);
    o.dishes = await loadOrderDishes(db, r.id);
    orders.push(o);
  }
  return { vendor: { id: vendor.id, slug: vendor.slug, name: vendor.name }, orders };
}

async function updateOrderStatus(db, args) {
  const orderId = reqInt(args.order_id, "order_id");
  const status = reqStr(args.status, "status", 50);
  if (!ORDER_STATUSES.includes(status)) throw new Error(`Unknown status: ${status}`);
  const order = await qFirst(db, "SELECT * FROM orders WHERE id = ?", [orderId]);
  if (!order) throw new Error(`Unknown order: ${orderId}`);
  const allowed = ALLOWED_MOVES[order.status] || [];
  if (!allowed.includes(status)) {
    throw new Error(`Cannot move an order from ${order.status} to ${status}`);
  }
  await qRun(db, "UPDATE orders SET status = ? WHERE id = ?", [status, orderId]);
  const updated = await qFirst(
    db,
    "SELECT o.*, p.name AS pack_name FROM orders o JOIN packs p ON p.id = o.pack_id WHERE o.id = ?",
    [orderId],
  );
  const o = rowToOrder(updated);
  o.dishes = await loadOrderDishes(db, orderId);
  return { order: o };
}

async function deleteOrder(db, args) {
  const orderId = reqInt(args.order_id, "order_id");
  await qRun(db, "DELETE FROM order_dishes WHERE order_id = ?", [orderId]);
  const info = await qRun(db, "DELETE FROM orders WHERE id = ?", [orderId]);
  if ((info.meta.changes || 0) === 0) throw new Error(`Unknown order: ${orderId}`);
  return { deleted: orderId };
}

async function deleteMenu(db, args) {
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

async function activateMenu(db, args) {
  const menuId = reqInt(args.menu_id, "menu_id");
  const menu = await qFirst(db, "SELECT * FROM menus WHERE id = ?", [menuId]);
  if (!menu) throw new Error(`Unknown menu: ${menuId}`);
  // The activated menu becomes the current one; other active menus are archived.
  await qRun(db, "UPDATE menus SET status = 'archived' WHERE vendor_id = ? AND status = 'active'", [menu.vendor_id]);
  await qRun(db, "UPDATE menus SET status = 'active' WHERE id = ?", [menuId]);
  return { menu_id: menuId, label: menu.label, menu_date: menu.menu_date, status: "active" };
}

async function publishMenu(db, args) {
  const slug = reqStr(args.slug, "slug", 100);
  const vendor = await getVendorBySlug(db, slug);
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
  // The new menu becomes the current one; older active menus are archived.
  await qRun(db, "UPDATE menus SET status = 'archived' WHERE vendor_id = ? AND status = 'active'", [vendor.id]);
  const info = await qRun(
    db,
    "INSERT INTO menus (vendor_id, label, menu_date, deadline_at, status) VALUES (?, ?, ?, ?, 'active')",
    [vendor.id, label, menuDate, deadlineAt],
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

async function setOrderingPaused(db, args) {
  const slug = reqStr(args.slug, "slug", 100);
  const vendor = await getVendorBySlug(db, slug);
  const paused = args.paused;
  if (typeof paused !== "boolean") throw new Error("paused must be true or false");
  await qRun(db, "UPDATE vendors SET ordering_paused = ? WHERE id = ?", [paused ? 1 : 0, vendor.id]);
  return { slug: vendor.slug, ordering_paused: paused };
}

const ACTIONS = {
  getVendorPage,
  listVendors,
  placeOrder,
  listOrders,
  updateOrderStatus,
  deleteOrder,
  deleteMenu,
  activateMenu,
  publishMenu,
  setOrderingPaused,
  getGuide: async () => ({ guide: GUIDE }),
};

async function callAction(db, action, args) {
  const fn = ACTIONS[action];
  if (!fn) throw new Error(`Unknown action: ${action}`);
  return await fn(db, args || {});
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
      "List the food vendors on the site (one ordering page per vendor). Each vendor has a slug used by the other tools.",
    inputSchema: { type: "object", properties: {}, required: [] },
    spec: {},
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
      "Place an order for a vendor's current menu. dish_ids must list exactly as many curries as the pack includes (5 for the 5-curries pack, 7 for the all-7 pack). Payment is by e-transfer: the result gives the vendor's e-transfer email and the order number to put in the transfer message. The order starts as awaiting_payment until the vendor confirms the transfer arrived.",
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
        address: { type: "string" },
        postal_code: { type: "string" },
        notes: { type: "string" },
      },
      required: ["vendor_slug", "menu_id", "pack_id", "dish_ids", "customer_name", "customer_phone", "address"],
    },
    spec: {
      vendor_slug: { type: "string", required: true },
      menu_id: { type: "integer", required: true },
      pack_id: { type: "integer", required: true },
      dish_ids: { type: "array", required: true },
      extra_ids: { type: "array", required: false },
      customer_name: { type: "string", required: true },
      customer_phone: { type: "string", required: true },
      address: { type: "string", required: true },
      postal_code: { type: "string", required: false },
      notes: { type: "string", required: false },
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
    }),
    action: "placeOrder",
  },
  {
    name: "list_orders",
    description:
      "List a vendor's orders, newest first, with customer, pack, dishes picked, address, phone, total and status. Optionally filter by status: awaiting_payment, confirmed, ready, delivered, cancelled.",
    inputSchema: {
      type: "object",
      properties: {
        vendor_slug: { type: "string" },
        status: { type: "string", enum: ORDER_STATUSES },
      },
      required: ["vendor_slug"],
    },
    spec: {
      vendor_slug: { type: "string", required: true },
      status: { type: "string", required: false },
    },
    mapArgs: (a) => ({ slug: a.vendor_slug, status: a.status }),
    action: "listOrders",
  },
  {
    name: "update_order_status",
    description:
      "Move an order through awaiting_payment -> confirmed -> ready -> delivered (or cancel from awaiting_payment or confirmed). Confirm payment when the customer's e-transfer arrives.",
    inputSchema: {
      type: "object",
      properties: {
        order_id: { type: "integer" },
        status: { type: "string", enum: ORDER_STATUSES },
      },
      required: ["order_id", "status"],
    },
    spec: {
      order_id: { type: "integer", required: true },
      status: { type: "string", required: true },
    },
    action: "updateOrderStatus",
  },
  {
    name: "publish_menu",
    description:
      "Publish a vendor's next weekly menu. The new menu becomes the current one; the previous active menu is archived. Dishes are {name, detail, category (curry|extra), is_halal, price_cents}; packs are {name, dish_count, price_cents, freebies}. deadline_at is an ISO date/time with the Vancouver offset, e.g. 2026-12-17T18:00:00-07:00.",
    inputSchema: {
      type: "object",
      properties: {
        vendor_slug: { type: "string" },
        label: { type: "string" },
        menu_date: { type: "string", description: "YYYY-MM-DD" },
        deadline_at: { type: "string", description: "ISO date/time, e.g. 2026-12-17T18:00:00-07:00" },
        dishes: { type: "array", items: { type: "object" } },
        packs: { type: "array", items: { type: "object" } },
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
    },
    mapArgs: (a) => ({
      slug: a.vendor_slug,
      label: a.label,
      menu_date: a.menu_date,
      deadline_at: a.deadline_at,
      dishes: a.dishes,
      packs: a.packs,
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
<title>Ambula — Sri Lankan Food Ordering</title>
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
input[type=text],input[type=tel],input[type=date],input[type=datetime-local],textarea,select{width:100%;padding:11px;border:1px solid #c9c0a8;border-radius:10px;font-size:16px;margin-top:4px;background:#fff;font-family:inherit}
textarea{min-height:90px}
button.btn{display:block;width:100%;padding:14px;border:0;border-radius:12px;background:var(--green);color:#fff;font-size:17px;font-weight:700;margin-top:16px;cursor:pointer}
button.btn:disabled{background:#9a958a;cursor:not-allowed}
button.btn.red{background:var(--red)}
button.btn.ghost{background:#fff;color:var(--green);border:2px solid var(--green)}
button.small{width:auto;display:inline-block;padding:8px 14px;font-size:14px;margin:6px 6px 0 0}
.chip{display:inline-block;padding:7px 12px;border-radius:20px;border:1px solid var(--line);background:#fff;font-size:13px;margin:4px 4px 0 0;cursor:pointer}
.chip.sel{background:var(--green);color:#fff;border-color:var(--green)}
.order{border:1px solid var(--line);border-radius:12px;padding:12px;margin-top:10px;background:#fff}
.order .top{display:flex;justify-content:space-between;gap:8px;align-items:baseline}
.order .num{font-weight:800;font-size:16px}
.status{display:inline-block;border-radius:20px;padding:2px 10px;font-size:12px;font-weight:700}
.st-awaiting_payment{background:#fff4d6;color:#7a5b00}
.st-confirmed{background:#dbeafe;color:#1d4ed8}
.st-ready{background:#e9d5ff;color:#6b21a8}
.st-delivered{background:#dcfce7;color:#166534}
.st-cancelled{background:#fee2e2;color:#991b1b}
.etransfer{background:#eef6ee;border:1px solid var(--green);border-radius:12px;padding:14px;margin-top:14px}
.etransfer .email{font-size:19px;font-weight:800;word-break:break-all}
.placeholder-note{background:#fff4d6;border:1px solid var(--gold);border-radius:8px;padding:8px;margin-top:8px;font-size:13px}
.tabs{position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid var(--line);display:flex;justify-content:center;padding:8px 8px calc(8px + env(safe-area-inset-bottom));z-index:10}
.tabs button{flex:1;max-width:300px;padding:12px;border:0;background:none;font-size:16px;font-weight:700;color:var(--muted);cursor:pointer}
.tabs button.sel{color:var(--green)}
footer{text-align:center;color:var(--muted);font-size:12px;margin-top:22px}
</style>
</head>
<body>
<header>
  <h1>Ambula</h1>
  <div class="tag">The Taste of Ceylon Authentic Food</div>
  <div class="phone">Order by phone: <a href="tel:+17788344261">778-834-4261</a></div>
</header>
<div class="wrap">
  <div id="view-order"></div>
  <div id="view-vendor" style="display:none"></div>
  <footer>Built for the vendors of SriLankan FOOD in BC, Canada.<br>Vendor view has no login yet — prototype.</footer>
</div>
<nav class="tabs">
  <button id="tab-order" class="sel" onclick="showTab('order')">Order</button>
  <button id="tab-vendor" onclick="showTab('vendor')">Vendor</button>
</nav>
<script>
var state = { data: null, packId: null, dishes: {}, extras: {}, zoneMsg: '', zone: null, orders: [], filter: 'all', clockOffset: 0 };
function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function api(action, args) {
  return fetch('/actions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: action, args: args || {} }) })
    .then(function (r) { return r.json(); })
    .then(function (j) { if (!j.ok) throw new Error(j.error || 'Request failed'); return j; });
}
function showTab(t) {
  document.getElementById('view-order').style.display = t === 'order' ? '' : 'none';
  document.getElementById('view-vendor').style.display = t === 'vendor' ? '' : 'none';
  document.getElementById('tab-order').className = t === 'order' ? 'sel' : '';
  document.getElementById('tab-vendor').className = t === 'vendor' ? 'sel' : '';
  if (t === 'vendor') loadVendor();
}
function fmtDate(iso) {
  var d = new Date(iso + 'T12:00:00');
  return d.toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
}
function money(c) { return '$' + (c / 100).toFixed(2); }
function curries() { return (state.data ? state.data.dishes : []).filter(function (d) { return d.category === 'curry'; }); }
function extras() { return (state.data ? state.data.dishes : []).filter(function (d) { return d.category === 'extra'; }); }
function selPack() { return (state.data ? state.data.packs : []).find(function (p) { return p.id === state.packId; }) || null; }
function pickedCount() { return Object.keys(state.dishes).length; }

function load() {
  api('getVendorPage', { slug: 'ambula' }).then(function (j) {
    state.data = j;
    state.clockOffset = Date.parse(j.server_now) - Date.now();
    var first = j.packs[0];
    if (first) { state.packId = first.id; }
    if (selPack() && selPack().dish_count === 7) {
      curries().forEach(function (d) { state.dishes[d.id] = true; });
    }
    renderOrder();
    setInterval(tick, 1000);
    tick();
  }).catch(function (e) {
    document.getElementById('view-order').innerHTML = '<div class="card"><h2>Could not load the menu</h2><p class="muted">' + esc(e.message) + '</p></div>';
  });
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
  var d = state.data, v = d.vendor, m = d.menu;
  var h = '';
  h += '<div class="hero"><img src="/flyer.jpg" alt="Ambula Friday Curry Packs flyer"></div>';
  if (!m) {
    h += '<div class="card"><h2>No menu this week</h2><p class="muted">Ambula has not published this week\\'s menu yet. Check back soon.</p></div>';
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
  h += '<div class="card"><h2>4. Delivery check</h2>'
    + '<label>Postal code<input type="text" id="postal" placeholder="e.g. V6B 1A1" maxlength="7"></label>'
    + '<button class="btn ghost" onclick="checkZone()">Check delivery</button>'
    + '<div class="notice' + (state.zoneMsg ? ' show' : '') + '" id="zone-msg">' + esc(state.zoneMsg) + '</div>'
    + '<p class="muted">Free delivery within 15 km of Ross Park, Vancouver. The vendor confirms delivery with your order.</p></div>';
  h += '<div class="card"><h2>5. Your details</h2>'
    + '<label>Name<input type="text" id="cname" autocomplete="name"></label>'
    + '<label>Phone<input type="tel" id="cphone" autocomplete="tel"></label>'
    + '<label>Delivery address<input type="text" id="caddr" autocomplete="street-address" placeholder="Street, unit, city"></label>'
    + '<label>Notes for the vendor (optional)<textarea id="cnotes" placeholder="e.g. no spicy, leave at the door"></textarea></label>'
    + '<div class="notice" id="form-notice"></div>'
    + '<button class="btn" id="place-btn" onclick="submitOrder()"' + (closed ? ' disabled' : '') + '>Place order</button>'
    + '</div>';
  document.getElementById('view-order').innerHTML = h;
  var pc = document.getElementById('postal');
  if (pc && state.postal) pc.value = state.postal;
}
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
  if (!pc) { state.zoneMsg = 'Enter your postal code to check.'; note('zone-msg', state.zoneMsg); return; }
  if (/^V/i.test(pc)) {
    state.zone = 1;
    state.zoneMsg = 'You are in the Lower Mainland — free delivery within 15 km of Ross Park. The vendor will confirm delivery with your order.';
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
  var addr = document.getElementById('caddr').value.trim();
  var notes = document.getElementById('cnotes').value.trim();
  var postal = (document.getElementById('postal').value || '').trim();
  if (!name || !phone || !addr) { note('form-notice', 'Please fill in your name, phone and delivery address.'); return; }
  var btn = document.getElementById('place-btn');
  btn.disabled = true; btn.textContent = 'Placing order…';
  api('placeOrder', {
    slug: 'ambula', menu_id: state.data.menu.id, pack_id: pack.id,
    dish_ids: Object.keys(state.dishes).map(function (x) { return parseInt(x, 10); }),
    extra_ids: Object.keys(state.extras).map(function (x) { return parseInt(x, 10); }),
    customer_name: name, customer_phone: phone, address: addr, postal_code: postal, notes: notes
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
    + '<p class="muted">For ' + esc(o.customer_name) + ' — ' + esc(o.address) + '</p></div>';
  h += '<div class="etransfer"><h2 style="margin:0 0 6px">Pay by e-transfer</h2>'
    + '<div class="email">' + esc(j.etransfer_email) + '</div>'
    + '<p>Amount: <b>' + money(o.total_cents) + '</b><br>Message: <b>' + esc(o.order_number) + '</b></p>'
    + '<p class="muted">' + esc(j.payment_note) + '</p>'
    + (j.etransfer_is_placeholder ? '<div class="placeholder-note">The vendor\\'s e-transfer email is a placeholder until they share the real one — your order is still recorded.</div>' : '')
    + '</div>';
  h += '<button class="btn ghost" onclick="location.reload()">Place another order</button>';
  document.getElementById('view-order').innerHTML = h;
  window.scrollTo(0, 0);
}
function loadVendor() {
  var el = document.getElementById('view-vendor');
  api('listOrders', { slug: 'ambula' }).then(function (j) {
    state.orders = j.orders;
    renderVendor();
  }).catch(function (e) {
    el.innerHTML = '<div class="card"><h2>Could not load orders</h2><p class="muted">' + esc(e.message) + '</p></div>';
  });
}
function renderVendor() {
  var d = state.data;
  var h = '<div class="card"><h2>Vendor — Orders</h2>'
    + '<p class="muted">Ambula · ' + (d && d.menu ? esc(d.menu.label) + ' ' + esc(d.menu.menu_date) : 'no menu') + '</p>'
    + '<button class="btn ' + (d && d.vendor.ordering_paused ? '' : 'red') + '" onclick="togglePause()">' + (d && d.vendor.ordering_paused ? 'Resume ordering' : 'Pause ordering (sold out)') + '</button></div>';
  var counts = {};
  state.orders.forEach(function (o) { counts[o.status] = (counts[o.status] || 0) + 1; });
  h += '<div class="card"><h2>Orders (' + state.orders.length + ')</h2>';
  ['all', 'awaiting_payment', 'confirmed', 'ready', 'delivered', 'cancelled'].forEach(function (f) {
    var label = f === 'all' ? 'All' : f.replace(/_/g, ' ');
    var n = f === 'all' ? state.orders.length : (counts[f] || 0);
    h += '<span class="chip' + (state.filter === f ? ' sel' : '') + '" onclick="setFilter(\\'' + f + '\\')">' + label + ' (' + n + ')</span>';
  });
  var list = state.orders.filter(function (o) { return state.filter === 'all' || o.status === state.filter; });
  if (!list.length) h += '<p class="muted">No orders here yet.</p>';
  list.forEach(function (o) {
    h += '<div class="order"><div class="top"><span class="num">' + esc(o.order_number) + '</span>'
      + '<span class="status st-' + o.status + '">' + o.status.replace(/_/g, ' ') + '</span></div>'
      + '<div><b>' + esc(o.customer_name) + '</b> · ' + esc(o.customer_phone) + '</div>'
      + '<div>' + esc(o.pack_name) + ' — ' + money(o.total_cents) + '</div>'
      + '<div class="muted">' + o.dishes.map(function (x) { return esc(x.name); }).join(', ') + '</div>'
      + '<div class="muted">' + esc(o.address) + (o.postal_code ? ' · ' + esc(o.postal_code) : '') + '</div>'
      + (o.notes ? '<div class="muted">Note: ' + esc(o.notes) + '</div>' : '')
      + '<div class="muted">' + esc(o.created_at) + '</div>';
    if (o.status === 'awaiting_payment') h += '<button class="btn small" onclick="setStatus(' + o.id + ', \\'confirmed\\')">Confirm payment</button><button class="btn small ghost" onclick="setStatus(' + o.id + ', \\'cancelled\\')">Cancel</button>';
    if (o.status === 'confirmed') h += '<button class="btn small" onclick="setStatus(' + o.id + ', \\'ready\\')">Mark ready</button><button class="btn small ghost" onclick="setStatus(' + o.id + ', \\'cancelled\\')">Cancel</button>';
    if (o.status === 'ready') h += '<button class="btn small" onclick="setStatus(' + o.id + ', \\'delivered\\')">Mark delivered</button>';
    h += '</div>';
  });
  h += '</div>';
  h += '<div class="card"><details><summary><b>Publish next week\\'s menu</b></summary>'
    + '<label>Label<input type="text" id="m-label" placeholder="Friday Special"></label>'
    + '<label>Menu date<input type="date" id="m-date"></label>'
    + '<label>Order deadline<input type="datetime-local" id="m-deadline"></label>'
    + '<label>Dishes — one per line: Name | detail | category (curry/extra) | halal 0/1<textarea id="m-dishes" placeholder="Mutton Curry | Halal | curry | 1"></textarea></label>'
    + '<label>Packs — one per line: Name | dish_count | price_cents | freebies<textarea id="m-packs" placeholder="5-Curries Pack | 5 | 6500 | Free Papadam &amp; Moru Chilly"></textarea></label>'
    + '<div class="notice" id="pub-notice"></div>'
    + '<button class="btn" onclick="publishMenu()">Publish menu</button>'
    + '<p class="muted">Publishing archives the current menu. Orders already placed keep working.</p>'
    + '</details></div>';
  document.getElementById('view-vendor').innerHTML = h;
}
function setFilter(f) { state.filter = f; renderVendor(); }
function setStatus(id, status) {
  api('updateOrderStatus', { order_id: id, status: status }).then(function () { loadVendor(); })
    .catch(function (e) { alert(e.message); });
}
function togglePause() {
  var paused = !(state.data && state.data.vendor.ordering_paused);
  api('setOrderingPaused', { slug: 'ambula', paused: paused }).then(function () {
    state.data.vendor.ordering_paused = paused;
    state.data.ordering_open = false;
    load(); loadVendor();
  }).catch(function (e) { alert(e.message); });
}
function publishMenu() {
  var label = document.getElementById('m-label').value.trim();
  var date = document.getElementById('m-date').value;
  var dl = document.getElementById('m-deadline').value;
  var dishes = document.getElementById('m-dishes').value.split('\\n').map(function (l) { return l.trim(); }).filter(Boolean).map(function (l) {
    var p = l.split('|').map(function (x) { return x.trim(); });
    return { name: p[0], detail: p[1] || '', category: p[2] || 'curry', is_halal: p[3] === '1' || p[3] === 'yes' };
  });
  var packs = document.getElementById('m-packs').value.split('\\n').map(function (l) { return l.trim(); }).filter(Boolean).map(function (l) {
    var p = l.split('|').map(function (x) { return x.trim(); });
    return { name: p[0], dish_count: parseInt(p[1], 10), price_cents: parseInt(p[2], 10), freebies: p[3] || '' };
  });
  if (!label || !date || !dl || !dishes.length || !packs.length) { note('pub-notice', 'Fill in the label, date, deadline, at least one dish and one pack.'); return; }
  var deadlineAt = dl.length === 16 ? dl + ':00-07:00' : dl;
  api('publishMenu', { slug: 'ambula', label: label, menu_date: date, deadline_at: deadlineAt, dishes: dishes, packs: packs })
    .then(function () { load(); loadVendor(); })
    .catch(function (e) { note('pub-notice', e.message); });
}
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
        const result = await callAction(db, body.action, body.args);
        return okJson(result);
      } catch (e) {
        return errJson(e instanceof Error ? e.message : "Action failed");
      }
    }

    if (url.pathname === "/mcp") {
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405 });
      }
      return handleMcp(request, {
        callAction: (a, args) => callAction(db, a, args),
        token: env.MCP_TOKEN,
      });
    }

    return new Response("Not found", { status: 404 });
  },
};
