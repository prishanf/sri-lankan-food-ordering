// Verify the live MCP server (run AFTER deploy).
// Node's fetch (undici) does not use proxy env vars, so no NO_PROXY issue.
// Sends a browser User-Agent: the zone returns 1010 for bare-library UAs.
//
// Flow: initialize -> tools/list (15) -> resources/list + read guide ->
// get_menu -> place_order round trip on a future test menu -> list_orders
// -> two-track update_order_status (payment paid, fulfilment preparing ->
// ready -> picked_up) + legacy single-status path on a pickup order ->
// pickup + cash via MCP -> admin tools: add_vendor, update_vendor
// (incl. logo_b64), set_vendor_pin, list_all_orders, deactivate_vendor,
// list_audit_log (audit entry, actor mcp, no secrets) -> delete test
// orders via MCP delete_order -> delete test menu via the vendor web
// actions (signed in with VENDOR_PIN) -> 401 with no token and with a
// wrong token. Live data ends clean apart from the example order.
//
// Usage: MCP_TOKEN=<token> VENDOR_PIN=<ambula pin> node verify-mcp.mjs
const BASE = "https://food.prishanfernando.com/mcp";
const TOKEN = process.env.MCP_TOKEN;
if (!TOKEN) { console.error("MCP_TOKEN env var required"); process.exit(1); }
const VENDOR_PIN = process.env.VENDOR_PIN;
if (!VENDOR_PIN) { console.error("VENDOR_PIN env var required (Ambula's 6-digit PIN, for menu cleanup)"); process.exit(1); }
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

let id = 0;
async function rpc(method, params, token) {
  const res = await fetch(BASE, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "accept": "application/json",
      "user-agent": UA,
      ...(token ? { authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
function call(tool, args) {
  return rpc("tools/call", { name: tool, arguments: args }, TOKEN);
}
function toolText(res) {
  if (res.body.error) throw new Error("RPC error: " + JSON.stringify(res.body.error));
  const c = res.body.result.content[0];
  if (res.body.result.isError) throw new Error("tool error: " + c.text);
  return JSON.parse(c.text);
}
function assert(cond, msg) { if (!cond) throw new Error("ASSERT: " + msg); }

const init = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "verify-mcp", version: "1.0.0" } }, TOKEN);
assert(init.status === 200, "initialize status " + init.status);
assert(init.body.result.protocolVersion === "2025-03-26", "protocol version");
assert(init.body.result.serverInfo.name === "sri-lankan-food-ordering", "server name");
console.log("initialize ok, protocol 2025-03-26");

const list = await rpc("tools/list", {}, TOKEN);
const names = list.body.result.tools.map((t) => t.name);
assert(names.length === 15, "expected 15 tools, got " + names.length);
for (const n of ["list_vendors", "get_menu", "place_order", "list_orders", "update_order_status", "delete_order", "publish_menu", "pause_ordering", "set_vendor_pin", "add_vendor", "update_vendor", "deactivate_vendor", "list_all_orders", "list_audit_log", "get_guide"]) {
  assert(names.includes(n), "missing tool " + n);
}
console.log("tools/list 15/15:", names.join(", "));

const resList = await rpc("resources/list", {}, TOKEN);
assert(resList.body.result.resources.some((r) => r.uri === "food-ordering://guide"), "guide resource missing");
const resRead = await rpc("resources/read", { uri: "food-ordering://guide" }, TOKEN);
assert(resRead.body.result.contents[0].text.length > 500, "guide too short");
console.log("resources/list + read guide ok (" + resRead.body.result.contents[0].text.length + " chars)");

const menu = toolText(await call("get_menu", { vendor_slug: "ambula" }));
assert(menu.vendor.name === "Ambula" && menu.dishes.length === 9 && menu.packs.length === 2, "menu shape");
const realMenuId = menu.menu.id;
console.log("get_menu ok: 9 dishes, 2 packs");

// Test menu with a future deadline (seeded menu's deadline may already be past).
const pub = toolText(await call("publish_menu", {
  vendor_slug: "ambula", label: "TEST MENU — DELETE ME", menu_date: "2026-12-18",
  deadline_at: "2026-12-17T18:00:00-07:00",
  dishes: [
    { name: "Mutton Curry", detail: "Halal", category: "curry", is_halal: true },
    { name: "Kingfish Curry", detail: "Coconut milk & pepper", category: "curry" },
    { name: "Spicy Fried Potato & Dry Fish", category: "curry" },
    { name: "Creamy Cashew Curry", category: "curry" },
    { name: "Sweet Mango Curry", category: "curry" },
    { name: "Tempered Long Beans Curry", category: "curry" },
    { name: "Broccoli Mallum", category: "curry" },
  ],
  packs: [
    { name: "5-Curries Pack", dish_count: 5, price_cents: 6500, freebies: "Free Papadam & Moru Chilly" },
    { name: "All 7 Curries Pack", dish_count: 7, price_cents: 9000, freebies: "Free 2-Egg Omelette, Papadam & Moru Chilly" },
  ],
}));
const menu2 = toolText(await call("get_menu", { vendor_slug: "ambula" }));
assert(menu2.ordering_open === true, "test menu should be open");
const curryIds = menu2.dishes.filter((d) => d.category === "curry").map((d) => d.id);
const pack5 = menu2.packs.find((p) => p.dish_count === 5);
const placed = toolText(await call("place_order", {
  vendor_slug: "ambula", menu_id: pub.menu_id, pack_id: pack5.id, dish_ids: curryIds.slice(0, 5),
  customer_name: "MCP Test", customer_phone: "604-555-0101", address: "2 Test Ave, Vancouver", postal_code: "V6B 1A1",
  payment_method: "cash", // e-transfer is refused while the vendor's e-transfer email is still the placeholder (P0-8)
}));
const order = placed.order;
assert(order.status === "awaiting_payment" && order.total_cents === 6500, "order shape");
assert(order.payment_status === "awaiting_payment" && order.fulfilment_status === "received", "two-track shape");
console.log("place_order ok:", order.order_number);

const listed = toolText(await call("list_orders", { vendor_slug: "ambula", payment_status: "awaiting_payment" }));
assert(listed.orders.some((o) => o.order_number === order.order_number), "order not listed");
// Two independent tracks: pay, then work the order.
const upPay = toolText(await call("update_order_status", { order_id: order.id, payment_status: "paid" }));
assert(upPay.order.payment_status === "paid" && upPay.order.fulfilment_status === "received", "payment paid");
assert(upPay.order.status === "confirmed", "legacy status confirmed");
console.log("payment_status -> paid");
for (const next of ["preparing", "ready", "picked_up"]) {
  const up = toolText(await call("update_order_status", { order_id: order.id, fulfilment_status: next }));
  assert(up.order.fulfilment_status === next, "fulfilment " + next);
  assert(up.order.payment_status === "paid", "payment untouched by fulfilment move");
  console.log("fulfilment_status ->", next);
}
// An invalid track move is refused.
try {
  toolText(await call("update_order_status", { order_id: order.id, payment_status: "awaiting_payment" }));
  throw new Error("paid -> awaiting_payment should have failed");
} catch (e) {
  assert(String(e.message).includes("Cannot move payment from paid to awaiting_payment"), "invalid move error: " + e.message);
  console.log("invalid move refused: paid -> awaiting_payment");
}

// Pickup + cash via MCP: no address needed, fields recorded on the order.
const placed2 = toolText(await call("place_order", {
  vendor_slug: "ambula", menu_id: pub.menu_id, pack_id: pack5.id, dish_ids: curryIds.slice(0, 5),
  customer_name: "MCP Pickup", customer_phone: "604-555-0102",
  fulfilment: "pickup", payment_method: "cash",
}));
const order2 = placed2.order;
assert(order2.fulfilment === "pickup" && order2.payment_method === "cash", "pickup/cash fields");
assert(order2.address === "", "pickup order should have no address");
assert(order2.payment_status === "awaiting_payment" && order2.fulfilment_status === "received", "two-track shape");
console.log("place_order pickup + cash ok:", order2.order_number);
// Pickup ends straight from confirmed via the LEGACY single status
// (old clients): confirmed = paid + received, then picked_up.
const up2a = toolText(await call("update_order_status", { order_id: order2.id, status: "confirmed" }));
assert(up2a.order.status === "confirmed" && up2a.order.payment_status === "paid" && up2a.order.fulfilment_status === "received", "legacy confirmed");
const up2 = toolText(await call("update_order_status", { order_id: order2.id, status: "picked_up" }));
assert(up2.order.status === "picked_up" && up2.order.payment_status === "paid" && up2.order.fulfilment_status === "picked_up", "legacy picked_up");
console.log("pickup order legacy status -> confirmed -> picked_up");

// Admin tools via MCP: add a test vendor, set its PIN, edit it, check the
// audit log (actor mcp, no secrets in details), list all orders, deactivate.
const added = toolText(await call("add_vendor", {
  name: "MCP Test Vendor", slug: "mcp-test-vendor", phone: "604-555-0198",
  email: "mcp-test@example.com", delivery_area: "Test area", tagline: "MCP test only",
}));
assert(added.vendor.slug === "mcp-test-vendor" && added.vendor.active === true, "add_vendor shape");
console.log("add_vendor ok: test vendor id", added.vendor.id);
const pinSet = toolText(await call("set_vendor_pin", { vendor_slug: "mcp-test-vendor", pin: "123456" }));
assert(pinSet.pin_set === true, "set_vendor_pin shape");
const updated = toolText(await call("update_vendor", { vendor_slug: "mcp-test-vendor", phone: "604-555-0197" }));
assert(updated.vendor.phone === "604-555-0197", "update_vendor shape");
// Logo via update_vendor (data:image/... URL, shown on the vendor page
// and in the directory); then clear it again.
const logo1x1 = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==";
const logoSet = toolText(await call("update_vendor", { vendor_slug: "mcp-test-vendor", logo_b64: logo1x1 }));
assert(logoSet.vendor.logo_b64 === logo1x1, "update_vendor logo_b64 shape");
const logoCleared = toolText(await call("update_vendor", { vendor_slug: "mcp-test-vendor", logo_b64: "" }));
assert(!logoCleared.vendor.logo_b64, "logo should clear");
console.log("update_vendor logo_b64 round trip ok");
const allOrders = toolText(await call("list_all_orders", {}));
assert(Array.isArray(allOrders.orders), "list_all_orders should return an orders array");
assert(allOrders.orders.every((o) => typeof o.payment_status === "string" && typeof o.fulfilment_status === "string" && typeof o.vendor_name === "string"), "list_all_orders orders must carry vendor name and two-track statuses");
// (The seeded example order AMB-EX-1000 was deleted per the Dec 10 UI/UX brief, so it is no longer asserted here.)
console.log("list_all_orders ok:", allOrders.orders.length, "orders across vendors");
const audit = toolText(await call("list_audit_log", { limit: 10 }));
const addedEntry = audit.entries.find((e) => e.action === "vendor_added" && e.details && e.details.slug === "mcp-test-vendor");
assert(addedEntry && addedEntry.actor === "mcp", "audit entry for vendor_added (actor mcp) missing");
assert(!JSON.stringify(audit.entries).includes("123456"), "audit log must never contain a PIN");
const pinEntry = audit.entries.find((e) => e.action === "vendor_pin_set");
assert(pinEntry && pinEntry.actor === "mcp", "audit entry for vendor_pin_set missing");
console.log("list_audit_log ok: vendor_added + vendor_pin_set recorded as mcp, no secrets in details");
const deact = toolText(await call("deactivate_vendor", { vendor_slug: "mcp-test-vendor" }));
assert(deact.vendor.active === false, "deactivate_vendor shape");
const vendors = toolText(await call("list_vendors", {}));
assert(!vendors.vendors.some((v) => v.slug === "mcp-test-vendor"), "deactivated vendor must not be listed");
console.log("deactivate_vendor ok: test vendor deactivated and hidden from the public list");

// Cleanup: delete test orders via the MCP delete_order tool; delete the
// test menu via the vendor web actions (signed in with VENDOR_PIN).
const act = async (action, args, cookie) => {
  const r = await fetch("https://food.prishanfernando.com/actions", {
    method: "POST", headers: { "content-type": "application/json", "user-agent": UA, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ action, args }),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(action + " failed: " + j.error);
  return j;
};
const loginRes = await fetch("https://food.prishanfernando.com/actions", {
  method: "POST", headers: { "content-type": "application/json", "user-agent": UA },
  body: JSON.stringify({ action: "loginWithPin", args: { slug: "ambula", pin: VENDOR_PIN } }),
});
const loginJson = await loginRes.json();
if (!loginJson.ok) throw new Error("vendor login failed: " + loginJson.error);
const cookie = loginRes.headers.get("set-cookie").split(";")[0];
console.log("vendor signed in for menu cleanup");
toolText(await call("delete_order", { order_id: order.id }));
toolText(await call("delete_order", { order_id: order2.id }));
await act("deleteMenu", { menu_id: pub.menu_id }, cookie);
await act("activateMenu", { menu_id: realMenuId }, cookie);
const clean = toolText(await call("list_orders", { vendor_slug: "ambula" }));
assert(clean.orders.length === 0, "orders not clean: " + JSON.stringify(clean.orders));
console.log("test orders + menu deleted; live data clean (example order AMB-EX-1000 deleted per the Dec 10 brief)");

// Auth failures.
const noToken = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "verify-mcp", version: "1.0.0" } }, null);
assert(noToken.status === 401, "no-token should be 401, got " + noToken.status);
const badToken = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "verify-mcp", version: "1.0.0" } }, "wrong-token");
assert(badToken.status === 401, "wrong-token should be 401, got " + badToken.status);
console.log("401 without token and with wrong token — ok");
console.log("MCP VERIFICATION PASSED");
