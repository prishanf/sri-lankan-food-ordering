#!/usr/bin/env python3
"""Verify the live web app (run AFTER deploy).

Uses urllib with a browser User-Agent: the zone returns Cloudflare 1010
(403) for bare-library UAs on POST /actions.

Flow: homepage 200 (vendors directory) -> getDirectory -> getVendorPage
-> /admin serves the admin login page -> place a test order on a FUTURE
test menu (published first, so verification works even after the seeded
menu's deadline) -> list -> payment paid -> fulfilment preparing -> ready
-> delivered (two tracks, plus the legacy single-status path) -> vendor
profile edit + logo round trip -> delete the test order and the test menu.
Live data ends clean.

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
# The home page is the vendors directory now (generic header, no Ambula
# branding in the shell — the directory content renders client-side).
assert b"Sri Lankan Food Ordering" in raw and b'id="view-home"' in raw, "homepage missing directory shell"
assert b"<h1>Ambula</h1>" not in raw, "homepage still hardcodes the Ambula header"
print("homepage 200, vendors directory shell (generic header, no Ambula header),", len(raw), "bytes")

status, raw = req("GET", "/admin")
assert status == 200, status
assert b'id="view-admin"' in raw, "admin route missing the admin view"
assert b"Admin</a>" not in raw, "footer Admin link still present"
print("/admin 200, serves the app (admin login), no footer Admin link")

status, raw = req("GET", "/flyer.jpg")
assert status == 200 and raw[:3] == b"\xff\xd8\xff", "flyer not a JPEG"
print("flyer.jpg 200, JPEG,", len(raw), "bytes")

# Vendors directory: Ambula with the current deal.
directory = actions("getDirectory", {})
assert len(directory["vendors"]) == 1 and directory["vendors"][0]["slug"] == "ambula", directory
dv = directory["vendors"][0]
assert dv["menu"]["label"] == "Friday Special" and dv["menu"]["menu_date"] == "2026-12-11", dv
assert [p["price_cents"] for p in dv["menu"]["packs"]] == [6500, 9000], dv
assert dv["menu"]["ordering_open"] is True and directory["admin_setup"] is True, directory
print("directory: Ambula, Friday Special Dec 11, packs $65/$90, ordering open, admin set up")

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
who = actions("whoAmI", {})
assert who.get("vendor", {}).get("slug") == "ambula", who
print("whoAmI returns the signed-in vendor")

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
assert o["payment_status"] == "awaiting_payment" and o["fulfilment_status"] == "received", o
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
assert p["payment_status"] == "awaiting_payment" and p["fulfilment_status"] == "received", p
assert p.get("fulfilment") == "pickup" and p.get("payment_method") == "cash", p
assert p.get("address") == "", p
print("pickup + cash order placed:", p["order_number"], "no address, cash, WhatsApp", p.get("whatsapp_status"))

orders = actions("listOrders", {"slug": "ambula", "payment_status": "awaiting_payment"})
assert any(x["order_number"] == o["order_number"] for x in orders["orders"])
listed = [x for x in orders["orders"] if x["order_number"] == o["order_number"]][0]
assert listed.get("whatsapp_status") in ("sent", "not_configured", "failed"), listed
print("order listed under payment_status=awaiting_payment, WhatsApp status visible to vendor")

# Two independent tracks on the delivery order: pay, then work the order.
def set_order(order_id, **kwargs):
    # updateOrderStatus, tolerating the urllib retry artifact: if a
    # request lands but its response is lost (RemoteDisconnected /
    # truncated chunked read), req() retries it and the retry is
    # rejected as "Cannot move X to X". Re-read the order and confirm
    # the target state is already set instead of failing the run.
    try:
        return actions("updateOrderStatus", {"order_id": order_id, **kwargs})
    except AssertionError as e:
        msg = str(e)
        for key, target in kwargs.items():
            if f"from {target}" in msg and f"to {target}" in msg:
                orders = actions("listOrders", {"slug": "ambula"})
                cur = [x for x in orders["orders"] if x["id"] == order_id][0]
                field = "status" if key == "status" else key
                assert cur[field] == target, (cur, target)
                return {"order": cur}
        raise

up = set_order(o["id"], payment_status="paid")
assert up["order"]["payment_status"] == "paid" and up["order"]["fulfilment_status"] == "received", up
assert up["order"]["status"] == "confirmed", up  # legacy status derived
print("payment -> paid (legacy status confirmed, fulfilment still received)")
up = set_order(o["id"], fulfilment_status="preparing")
assert up["order"]["fulfilment_status"] == "preparing" and up["order"]["payment_status"] == "paid", up
print("fulfilment -> preparing (payment untouched)")
up = set_order(o["id"], fulfilment_status="ready")
assert up["order"]["fulfilment_status"] == "ready" and up["order"]["status"] == "ready", up
print("fulfilment -> ready (legacy status ready)")
# An invalid track move is refused (a paid order can't go back to unpaid).
try:
    actions("updateOrderStatus", {"order_id": o["id"], "payment_status": "awaiting_payment"})
    raise SystemExit("ERROR: paid -> awaiting_payment was accepted")
except AssertionError as e:
    assert "Cannot move payment from paid to awaiting_payment" in str(e), e
    print("invalid move refused: paid -> awaiting_payment")
up = set_order(o["id"], fulfilment_status="delivered")
assert up["order"]["fulfilment_status"] == "delivered" and up["order"]["status"] == "delivered", up
print("fulfilment -> delivered")

# Pickup order through the LEGACY single status (old clients): confirmed
# then picked_up straight from confirmed (no separate ready step).
for nxt in ("confirmed", "picked_up"):
    up = set_order(p["id"], status=nxt)
    assert up["order"]["status"] == nxt, up
    print("pickup order legacy status ->", nxt, "(payment", up["order"]["payment_status"] + ", fulfilment", up["order"]["fulfilment_status"] + ")")

# Vendor profile edit + logo round trip (then revert to the real values).
mine = actions("getMyVendor", {"slug": "ambula"})
assert mine["vendor"]["name"] == "Ambula" and mine["vendor"]["tagline"] == "The Taste of Ceylon Authentic Food", mine
prof = actions("updateVendorProfile", {
    "slug": "ambula", "tagline": "TEST TAGLINE — REVERT ME", "logo_b64": FLYER_1X1,
})
assert prof["vendor"]["tagline"] == "TEST TAGLINE — REVERT ME", prof
assert prof["vendor"]["logo_b64"] == FLYER_1X1, prof
page = actions("getVendorPage", {"slug": "ambula"})
assert page["vendor"]["tagline"] == "TEST TAGLINE — REVERT ME" and page["vendor"]["logo_b64"] == FLYER_1X1, page
directory = actions("getDirectory", {})
assert directory["vendors"][0]["logo_b64"] == FLYER_1X1, directory
print("profile edit + logo round trip: tagline and logo visible on the ordering page and in the directory")
prof = actions("updateVendorProfile", {
    "slug": "ambula", "tagline": "The Taste of Ceylon Authentic Food", "logo_b64": "",
})
assert prof["vendor"]["tagline"] == "The Taste of Ceylon Authentic Food" and not prof["vendor"]["logo_b64"], prof
print("profile reverted to the real tagline, logo cleared")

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
