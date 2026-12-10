// Verify the live MCP server (run AFTER deploy).
// Node's fetch (undici) does not use proxy env vars, so no NO_PROXY issue.
// Sends a browser User-Agent: the zone returns 1010 for bare-library UAs.
//
// Flow: initialize -> tools/list (8) -> resources/list + read guide ->
// get_menu -> place_order round trip on a future test menu -> list_orders
// -> update_order_status through to delivered -> delete test order/menu
// -> 401 with no token and with a wrong token. Live data ends clean.
//
// Usage: MCP_TOKEN=<token> node verify-mcp.mjs
const BASE = "https://food.prishanfernando.com/mcp";
const TOKEN = process.env.MCP_TOKEN;
if (!TOKEN) { console.error("MCP_TOKEN env var required"); process.exit(1); }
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
assert(names.length === 8, "expected 8 tools, got " + names.length);
for (const n of ["list_vendors", "get_menu", "place_order", "list_orders", "update_order_status", "publish_menu", "pause_ordering", "get_guide"]) {
  assert(names.includes(n), "missing tool " + n);
}
console.log("tools/list 8/8:", names.join(", "));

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
}));
const order = placed.order;
assert(order.status === "awaiting_payment" && order.total_cents === 6500, "order shape");
console.log("place_order ok:", order.order_number);

const listed = toolText(await call("list_orders", { vendor_slug: "ambula", status: "awaiting_payment" }));
assert(listed.orders.some((o) => o.order_number === order.order_number), "order not listed");
for (const next of ["confirmed", "ready", "delivered"]) {
  const up = toolText(await call("update_order_status", { order_id: order.id, status: next }));
  assert(up.order.status === next, "status " + next);
  console.log("status ->", next);
}

// Cleanup via the web actions (deleteOrder/deleteMenu are not MCP tools).
const act = async (action, args) => {
  const r = await fetch("https://food.prishanfernando.com/actions", {
    method: "POST", headers: { "content-type": "application/json", "user-agent": UA },
    body: JSON.stringify({ action, args }),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(action + " failed: " + j.error);
  return j;
};
await act("deleteOrder", { order_id: order.id });
await act("deleteMenu", { menu_id: pub.menu_id });
await act("activateMenu", { menu_id: realMenuId });
const clean = toolText(await call("list_orders", { vendor_slug: "ambula" }));
assert(clean.orders.length === 0, "orders not clean");
console.log("test order + menu deleted; live data clean");

// Auth failures.
const noToken = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "verify-mcp", version: "1.0.0" } }, null);
assert(noToken.status === 401, "no-token should be 401, got " + noToken.status);
const badToken = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "verify-mcp", version: "1.0.0" } }, "wrong-token");
assert(badToken.status === 401, "wrong-token should be 401, got " + badToken.status);
console.log("401 without token and with wrong token — ok");
console.log("MCP VERIFICATION PASSED");
