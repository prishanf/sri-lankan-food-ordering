#!/usr/bin/env python3
"""Verify the live web app (run AFTER deploy).

Uses urllib with a browser User-Agent: the zone returns Cloudflare 1010
(403) for bare-library UAs on POST /actions.

Flow: homepage 200 -> getVendorPage -> place a test order on a FUTURE
test menu (published first, so verification works even after the seeded
menu's deadline) -> list -> confirm payment -> ready -> delivered ->
delete the test order and the test menu. Live data ends clean.

Usage: python3 verify-web.py
"""
import http.client
import http.cookiejar
import json
import os
import urllib.error
import urllib.request

BASE = "https://food.prishanfernando.com"
UA = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"}

# Vendor actions need a session cookie now: sign in with the vendor PIN
# (VENDOR_PIN env) and keep the cookie for the rest of the run.
JAR = http.cookiejar.CookieJar()
OPENER = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(JAR))


def req(method, path, body=None):
    # urllib intermittently hits RemoteDisconnected / truncated chunked
    # reads against the Cloudflare edge (curl is unaffected); retry a
    # few times and keep the longest partial body seen.
    last_partial = b""
    last_status = 0
    for _attempt in range(3):
        r = urllib.request.Request(BASE + path, method=method,
                                   data=json.dumps(body).encode() if body is not None else None,
                                   headers={"Content-Type": "application/json", **UA})
        try:
            with OPENER.open(r) as resp:
                last_status = resp.status
                try:
                    return last_status, resp.read()
                except http.client.IncompleteRead as e:
                    partial = e.partial
                    cause = getattr(e, "__cause__", None)
                    if cause is not None and getattr(cause, "partial", b""):
                        partial = cause.partial
                    if len(partial) > len(last_partial):
                        last_partial = partial
        except http.client.RemoteDisconnected:
            continue
    if last_partial:
        return last_status, last_partial
    raise RuntimeError(f"{method} {path} failed after 3 attempts (remote disconnected)")


def actions(action, args):
    try:
        status, raw = req("POST", "/actions", {"action": action, "args": args})
    except urllib.error.HTTPError as e:
        # The worker returns HTTP 400 for action errors; surface the body
        # so callers can assert on the error text.
        status, raw = e.code, e.read()
    j = json.loads(raw)
    assert status == 200, (action, status, raw[:300])
    assert j.get("ok"), (action, j)
    return j


status, raw = req("GET", "/")
assert status == 200, status
assert b"Ambula" in raw and b"flyer.jpg" in raw, "homepage missing Ambula/flyer"
print("homepage 200, Ambula + flyer present,", len(raw), "bytes")

status, raw = req("GET", "/flyer.jpg")
assert status == 200 and raw[:3] == b"\xff\xd8\xff", "flyer not a JPEG"
print("flyer.jpg 200, JPEG,", len(raw), "bytes")

page = actions("getVendorPage", {"slug": "ambula"})
assert page["vendor"]["name"] == "Ambula", page["vendor"]
assert len(page["dishes"]) == 9, page["dishes"]  # 7 curries + 2 extras
assert len(page["packs"]) == 2
assert page["packs"][0]["price_cents"] == 6500 and page["packs"][1]["price_cents"] == 9000
real_menu_id = page["menu"]["id"]
print("menu loads: 7 curries + 2 extras, packs $65/$90, ordering_open =", page["ordering_open"])

# Vendor sign-in (VENDOR_PIN env) — vendor actions 401 without a session.
pin = os.environ.get("VENDOR_PIN")
assert pin, "VENDOR_PIN env is required (Ambula's 6-digit PIN)"
signed = actions("loginWithPin", {"slug": "ambula", "pin": pin})
assert signed.get("vendor", {}).get("slug") == "ambula", signed
print("vendor signed in with PIN, session cookie set")

# Publish a future test menu so the round trip works after the seeded deadline.
# Includes a tiny flyer image (1x1 JPEG data URL) to verify the per-menu
# image upload path end to end.
FLYER_1X1 = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q=="
menu = actions("publishMenu", {
    "slug": "ambula", "label": "TEST MENU — DELETE ME", "menu_date": "2026-12-18",
    "deadline_at": "2026-12-17T18:00:00-07:00",
    "dishes": [
        {"name": "Mutton Curry", "detail": "Halal", "category": "curry", "is_halal": True},
        {"name": "Kingfish Curry", "detail": "Coconut milk & pepper", "category": "curry"},
        {"name": "Spicy Fried Potato & Dry Fish", "category": "curry"},
        {"name": "Creamy Cashew Curry", "category": "curry"},
        {"name": "Sweet Mango Curry", "category": "curry"},
        {"name": "Tempered Long Beans Curry", "category": "curry"},
        {"name": "Broccoli Mallum", "category": "curry"},
        {"name": "Chicken Fried Rice", "category": "extra"},
    ],
    "packs": [
        {"name": "5-Curries Pack", "dish_count": 5, "price_cents": 6500, "freebies": "Free Papadam & Moru Chilly"},
        {"name": "All 7 Curries Pack", "dish_count": 7, "price_cents": 9000, "freebies": "Free 2-Egg Omelette, Papadam & Moru Chilly"},
    ],
    "image_b64": FLYER_1X1,
})
test_menu_id = menu["menu_id"]
page = actions("getVendorPage", {"slug": "ambula"})
assert page["ordering_open"] is True, page
assert page["menu"].get("image_b64") == FLYER_1X1, "menu flyer image not returned"
curry_ids = [d["id"] for d in page["dishes"] if d["category"] == "curry"]
pack5 = [p for p in page["packs"] if p["dish_count"] == 5][0]
print("test menu published, id =", test_menu_id, "ordering open, flyer image stored + returned")

# Wrong dish count must be refused (exactly-5 enforcement).
try:
    actions("placeOrder", {
        "slug": "ambula", "menu_id": test_menu_id, "pack_id": pack5["id"],
        "dish_ids": curry_ids[:4], "customer_name": "Test", "customer_phone": "604-555-0100",
        "address": "1 Test St, Vancouver", "postal_code": "V6B 1A1",
    })
    raise SystemExit("ERROR: 4-dish order for the 5-pack was accepted")
except AssertionError as e:
    assert "exactly 5" in str(e), e
    print("exactly-5 enforced: 4-dish order refused")

# Delivery order without an address must be refused.
try:
    actions("placeOrder", {
        "slug": "ambula", "menu_id": test_menu_id, "pack_id": pack5["id"],
        "dish_ids": curry_ids[:5], "customer_name": "Test", "customer_phone": "604-555-0100",
        "postal_code": "V6B 1A1",
    })
    raise SystemExit("ERROR: delivery order without an address was accepted")
except AssertionError as e:
    assert "address is required" in str(e), e
    print("delivery without address refused")

# Delivery check: V postal code in zone, non-V out of zone (order still places).
order = actions("placeOrder", {
    "slug": "ambula", "menu_id": test_menu_id, "pack_id": pack5["id"],
    "dish_ids": curry_ids[:5], "customer_name": "Test Customer", "customer_phone": "604-555-0100",
    "address": "1 Test St, Vancouver", "postal_code": "V6B 1A1", "notes": "verify",
})
o = order["order"]
assert o["status"] == "awaiting_payment" and o["total_cents"] == 6500
assert o["delivery_in_zone"] == 1
assert order["etransfer_is_placeholder"] is True
assert o.get("fulfilment") == "delivery" and o.get("payment_method") == "etransfer"
# WhatsApp secrets are set now (test recipient = the user's phone), so the
# notification is attempted and usually sent; with no secrets it would be
# "not_configured". Either way the order must succeed.
assert o.get("whatsapp_status") in ("sent", "not_configured", "failed"), o
print("delivery order placed:", o["order_number"], "awaiting_payment, in-zone, placeholder e-transfer shown, WhatsApp", o.get("whatsapp_status"))

# Pickup + cash order: no address, no postal code — must complete, and the
# order must record pickup/cash (the UI shows no e-transfer details for it).
pickup = actions("placeOrder", {
    "slug": "ambula", "menu_id": test_menu_id, "pack_id": pack5["id"],
    "dish_ids": curry_ids[:5], "customer_name": "Pickup Test", "customer_phone": "604-555-0102",
    "fulfilment": "pickup", "payment_method": "cash", "notes": "pickup verify",
})
p = pickup["order"]
assert p["status"] == "awaiting_payment" and p["total_cents"] == 6500
assert p.get("fulfilment") == "pickup" and p.get("payment_method") == "cash", p
assert p.get("address") == "", p
print("pickup + cash order placed:", p["order_number"], "no address, cash, WhatsApp", p.get("whatsapp_status"))

orders = actions("listOrders", {"slug": "ambula", "status": "awaiting_payment"})
assert any(x["order_number"] == o["order_number"] for x in orders["orders"])
listed = [x for x in orders["orders"] if x["order_number"] == o["order_number"]][0]
assert listed.get("whatsapp_status") in ("sent", "not_configured", "failed"), listed
print("order listed under awaiting_payment, WhatsApp status visible to vendor")

for nxt in ("confirmed", "ready", "picked_up"):
    try:
        up = actions("updateOrderStatus", {"order_id": o["id"], "status": nxt})
        assert up["order"]["status"] == nxt, up
    except AssertionError as e:
        # A retried request can land after the first already applied it;
        # already-in-target-state means the transition happened.
        if f"Cannot move an order from {nxt} to {nxt}" not in str(e):
            raise
    print("delivery order status ->", nxt)

# Pickup can also end straight from confirmed (no separate "ready" step).
for nxt in ("confirmed", "picked_up"):
    up = actions("updateOrderStatus", {"order_id": p["id"], "status": nxt})
    assert up["order"]["status"] == nxt, up
    print("pickup order status ->", nxt)

def delete_ignoring_unknown(action, args, phrase):
    # A retried delete can land after the first already deleted the row;
    # "unknown" then means the delete already happened.
    try:
        actions(action, args)
    except AssertionError as e:
        if phrase not in str(e):
            raise

delete_ignoring_unknown("deleteOrder", {"order_id": o["id"]}, "Unknown order")
delete_ignoring_unknown("deleteOrder", {"order_id": p["id"]}, "Unknown order")
delete_ignoring_unknown("deleteMenu", {"menu_id": test_menu_id}, "Unknown menu")
actions("activateMenu", {"menu_id": real_menu_id})
final = actions("getVendorPage", {"slug": "ambula"})
assert final["menu"]["menu_date"] == "2026-12-11", final["menu"]
orders = actions("listOrders", {"slug": "ambula"})
# Live data ends clean apart from the seeded example order (is_example=1),
# which stays so the vendor can see what an order looks like.
real_orders = [x for x in orders["orders"] if not x.get("is_example")]
assert real_orders == [], real_orders
assert any(x["order_number"] == "AMB-EX-1000" and x.get("is_example") for x in orders["orders"]), orders["orders"]
print("test orders + test menu deleted; live data clean apart from the example order AMB-EX-1000, real Dec 11 menu current")
print("WEB VERIFICATION PASSED")
