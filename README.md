# Sri Lankan Food Ordering

One ordering page per vendor, for the home food vendors in the WhatsApp
group **"SriLankan FOOD in BC, Canada"**. Customers order on the web
instead of by WhatsApp message; vendors see and process orders on their
phone.

Live: **https://food.prishanfernando.com/** (Cloudflare Worker + D1)

## How a vendor sells (the pattern from the flyers)

- **One special a week**, cooked for a single day (Ambula's Friday packs,
  Grandma's Saturday special). The menu is for that day only.
- **Order deadline the day before, 6 PM.** After the deadline the page
  shows orders closed for the week — the vendor publishes next week's menu.
- **Pack pricing, not per-dish:** any 5 curries for $65, or all 7 for
  $90, with freebies bundled in (papadam, moru chilly, omelette).
- **Free delivery in a defined area** (e.g. within 15 km of Ross Park,
  Vancouver). The site checks the customer's postal code; the vendor
  confirms delivery on the order.
- **Payment is by e-transfer.** The customer sends it to the vendor's
  email with the order number in the message. The order stays
  "awaiting payment" until the vendor taps to confirm the transfer
  arrived.

## What the app does

**Home page — vendors directory** (mobile-first):

- Every active vendor in one place: logo, name, tagline, and their
  current deal (menu label, packs with prices, order deadline).
  Tapping a vendor opens their ordering page.

**Vendor ordering page** (`?vendor=<slug>`, e.g.
`food.prishanfernando.com/?vendor=ambula`):

- Vendor header (logo, name, tagline, phone) + this week's special,
  with the vendor's own menu flyer as the hero image.
- Pack builder: pick the 5-curries pack ($65) or all-7 pack ($90). On the
  5-pack the page lets the customer choose exactly 5 dishes and refuses
  a 6th; on the 7-pack all 7 are included.
- Extras (e.g. Chicken Fried Rice) — price on request.
- Live deadline countdown; after the deadline the page closes ordering.
- Delivery check: enter a postal code, get an in/out-of-zone answer.
- Checkout: delivery or pickup, e-transfer or cash, name, phone,
  address (delivery only), notes. Confirmation shows the order number
  and the vendor's e-transfer email with the amount.

**Vendor view** (same app, Vendor tab — phone-simple):

- Sign in by picking your business, then PIN or an emailed link.
- **Orders** — readable cards with customer / order sections, a
  payment badge and a fulfilment badge, and per-track controls:
  payment `awaiting_payment → paid` (or refunded/cancelled) and
  fulfilment `received → preparing → ready → delivered` or
  `picked up`. Workflow filter chips (To pay / Paid / Preparing /
  Ready / Done / Cancelled).
- **Publish menu** — publish next week's menu (label, date, deadline,
  dishes, packs, flyer photo) from a form.
- **Profile** — edit name, tagline, phone, email, e-transfer email,
  delivery area/notes and centre, upload a logo, copy the shareable
  ordering link, change the PIN. Pause ordering with one tap when
  sold out.

**Multi-vendor:** a second vendor (e.g. Grandma Menu) is just another
row in `vendors` with its own menus, dishes and packs — it appears in
the directory on the home page and gets its own ordering page at
`?vendor=<slug>`.

## MCP — let AI agents read and write orders

The live deployment also speaks MCP (Model Context Protocol) over
Streamable HTTP, so any MCP-compatible AI agent can read and write the
ordering data with permission.

- Endpoint: `POST https://food.prishanfernando.com/mcp`
- Protocol: MCP 2025-03-26, JSON-RPC 2.0
- Auth: `Authorization: Bearer <token>` on every request — no token (or a
  wrong one) gets HTTP 401. The token is a Cloudflare Worker secret
  (`MCP_TOKEN`); it is not in this repo and is never printed here.
- Tools (15): `list_vendors`, `get_menu`, `place_order`, `list_orders`,
  `update_order_status` (payment and fulfilment tracks, legacy single
  status still works), `delete_order`, `publish_menu`,
  `pause_ordering`, `set_vendor_pin`, `add_vendor`, `update_vendor`,
  `deactivate_vendor`, `list_all_orders`, `list_audit_log`,
  `get_guide` — each one mirrors the app's own action, with the same
  validation.
- Resource: `food-ordering://guide` — the ordering guide as Markdown
  (also available through the `get_guide` tool).

Example client config (Claude Desktop / any MCP client with Streamable
HTTP support — put your token in the `Authorization` header):

```json
{
  "mcpServers": {
    "sri-lankan-food-ordering": {
      "url": "https://food.prishanfernando.com/mcp",
      "headers": {
        "Authorization": "Bearer <your-token>"
      }
    }
  }
}
```

## WhatsApp order notifications

When an order is placed (web checkout or MCP `place_order`), the app
sends the vendor a WhatsApp message with the order details, via the
official WhatsApp Business Cloud API. It never fails the order — if
WhatsApp isn't configured the order still succeeds and the Vendor tab
shows "WhatsApp: not configured". Setup (Meta app, utility template,
secrets) is documented in [DEPLOYMENT.md](DEPLOYMENT.md).

## Run it

Single-file Cloudflare Worker, no dependencies, no build step beyond
embedding the flyer image:

```sh
python3 build.py        # embeds flyer.jpg into worker.js
```

`worker.src.js` is the source of truth; `worker.js` is the built
artifact that gets uploaded. Data lives in D1 (see `schema.sql` and
`seed.sql`); the database is not committed here.

## Deploying

See [DEPLOYMENT.md](DEPLOYMENT.md) for the Cloudflare deploy
(D1 database, Worker upload, DNS + route, `MCP_TOKEN` secret) and for
how to add a vendor or publish a new week's menu.

## Known limitations (prototype)

- **Admin is URL-only.** There is no Admin tab or footer link — admin
  lives at `food.prishanfernando.com/admin`, gated by the `ADMIN_PIN`
  Worker secret.
- **E-transfer email is a placeholder.** The seed uses
  `vendor-etransfer@example.com` — the vendor's real address is not on
  the flyer. Replace it before taking real orders; the app shows a
  placeholder badge until then.
- **Delivery check is a postal-code prefix check** (BC Lower Mainland
  codes start with V). The vendor confirms delivery on each order.
- **Extras are price on request** — the flyer lists no prices for them.
