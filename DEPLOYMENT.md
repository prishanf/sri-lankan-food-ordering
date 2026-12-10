# Deployment — Sri Lankan Food Ordering

Live site: **https://food.prishanfernando.com/**
Worker: `sri-lankan-food-ordering` · D1: `sri-lankan-food-ordering-db`
Zone: `prishanfernando.com`

## Architecture

Single-file Cloudflare Worker (`worker.src.js` → built `worker.js`),
no npm dependencies, no framework. It serves:

- `GET /` — the mobile-first SPA (inline HTML/CSS/JS, no build step):
  the home page is the **vendors directory** (logo, tagline, current
  deal per vendor); `?vendor=<slug>` opens one vendor's ordering page
  with their branding; `/admin` opens the admin login (the only way
  in — there is no Admin tab and no footer link)
- `GET /flyer.jpg` — the vendor's menu flyer (base64-embedded at build)
- `POST /actions` — `{ action, args }` JSON API backed by D1
- `POST /mcp` — Streamable HTTP MCP server (protocol 2025-03-26),
  Bearer-token protected

Data: D1 (SQLite). Tables: `vendors`, `menus`, `dishes`, `packs`,
`orders`, `order_dishes`, `vendor_sessions`, `vendor_magic_links`,
`admin_sessions`, `audit_logs`. The menu date and deadline are data
(a `menus` row), never hardcoded into page logic — a new week is
published as a new menu row. See `schema.sql` and `seed.sql`.

Key columns: `menus.image_b64` (that week's flyer photo, base64
data URL, shown as the hero on the customer page);
`orders.is_example` (the seeded example order), `orders.fulfilment`
(`delivery` | `pickup`), `orders.payment_method` (`etransfer` |
`cash`); `vendors.pin_hash` (salted SHA-256 of the vendor's 6-digit
PIN — the PIN itself is never stored), `vendors.email` (magic-link
sign-in), `vendors.active` (deactivated vendors keep their orders
but cannot sign in or take orders), `vendors.logo_b64` (the vendor's
logo, shown on their ordering page and in the directory). Order
statuses are two independent tracks: `payment_status`
(`awaiting_payment → paid`, plus `cancelled`/`refunded`) and
`fulfilment_status` (`received → preparing → ready → delivered` or
`picked_up`, plus `cancelled`). The old single `orders.status`
column is kept for backward compatibility and derived from the two
tracks (`paid` → `confirmed`, `ready`/`delivered`/`picked_up` from
fulfilment, `cancelled` if either track is cancelled). Migrations:
`migrate-order-status-v2.sql` (the two tracks + backfill),
`migrate-vendor-v3.sql` (`vendors.logo_b64`).

Every screen is mobile-first (vendors and Prishan work from their
phones): large tap targets, stacked layout, no horizontal scrolling.
Verify renders at a 390px viewport (`render-390.js` in this directory
runs jsdom against the live site), not just desktop width.

## Deploy (from this directory)

Prerequisites: the Cloudflare account connected (same account as the
other prishanfernando.com apps), Python 3.

```sh
# 1. Build the worker (embeds flyer.jpg)
python3 build.py

# 2. Create the D1 database and apply schema + seed (prints the DB id)
python3 deploy.py --only d1
#    -- or reuse an existing database:
python3 deploy.py --db-id <uuid> --only d1

# 3. Set the MCP token (generate once, keep it out of files/repo)
export MCP_TOKEN=$(openssl rand -hex 32)
python3 deploy.py --db-id <uuid> --only secret

# 4. Upload the worker (chunked via D1 staging — the worker is too
#    large for one `execute` argv)
python3 deploy.py --db-id <uuid> --only upload

# 5. DNS + Workers route for food.prishanfernando.com
python3 deploy.py --db-id <uuid> --only upload  # (no-op if done)
python3 deploy.py --only dns

# All stages in one go (needs the DB id after the first run):
python3 deploy.py --db-id <uuid>
```

`deploy.py` is idempotent for DNS/route (it checks before creating)
and for the D1 schema/seed (`CREATE TABLE IF NOT EXISTS`,
`INSERT OR IGNORE`).

## MCP token rotation

Generate a new token and re-set the secret — no redeploy needed:

```sh
export MCP_TOKEN=$(openssl rand -hex 32)
python3 deploy.py --db-id <uuid> --only secret
```

The old token stops working immediately. The token is never written
to any file, the repo, or memory — hand it to the user in chat only.

The same `--only secret` pattern sets the WhatsApp secrets below
and the auth/admin secrets:
`deploy.py` sets every known secret that is present in the
environment (`MCP_TOKEN`, `WHATSAPP_TOKEN`,
`WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_TEMPLATE`,
`WHATSAPP_TEST_RECIPIENT`, `RESEND_API_KEY`, `ADMIN_PIN`).
Delete a secret with `python3 deploy.py --delete-secret <NAME>`
(e.g. to remove a temporary ADMIN_PIN after testing).

## Vendor sign-in (PIN + magic link)

The Vendor tab is behind a sign-in. A vendor picks their business
from the list, then signs in with a 6-digit PIN (stored only as a
salted SHA-256 hash in `vendors.pin_hash`) or by email: they enter
their email, get a one-time sign-in link (single use, 15 minutes,
hash in `vendor_magic_links`), and the link opens the Vendor tab
signed in. Sessions live in D1 (`vendor_sessions`: token hash,
vendor_id, expiry) and ride in an HttpOnly Secure SameSite=Lax
cookie for 30 days. The Vendor tab calls `whoAmI` first, so a
returning vendor with a valid session goes straight to their
dashboard instead of the login picker.

All vendor web actions (`publishMenu`, `activateMenu`,
`pauseOrdering`, `listOrders`, `updateOrderStatus`, `deleteOrder`,
`deleteMenu`, `setVendorPin`, `updateVendorProfile`, `getMyVendor`)
require a valid vendor session cookie (or the MCP bearer for MCP
tools) and return 401 without one. Customer actions (`getDirectory`,
`getVendorPage`, `placeOrder`) stay public.

The signed-in vendor dashboard has three sections (segmented
control): **Orders** (readable cards with customer / order sections,
a payment badge and a fulfilment badge, per-track controls, workflow
filter chips), **Publish menu**, and **Profile** (edit name, tagline,
phone, email, e-transfer email, delivery area/notes and centre, logo
upload, "Share your ordering link" row with a copy button, Change my
PIN). Each vendor's ordering page is shareable at
`https://food.prishanfernando.com/?vendor=<slug>`.

- Set/rotate a vendor's PIN: MCP `set_vendor_pin` (bearer-protected),
  the admin page, or the Vendor tab's "Change my PIN". A PIN is never
  logged or stored in plain text. Ambula's PIN was generated at
  deploy time and handed to Prishan in chat — it lives nowhere in
  files or the repo. Ambula's `vendors.email` is empty, so magic link
  does not work for them until Prishan provides their email.
- Magic link email goes via Resend (`RESEND_API_KEY` secret,
  from `noreply@prishanfernando.com` — the sending domain must be
  verified in Resend). If the key is unset, the login page says
  "email sign-in isn't set up yet — use your PIN" and nothing breaks.

## Super-admin (Prishan only)

Admin is reachable **only at `https://food.prishanfernando.com/admin`**
— there is no Admin tab and no footer link. The Worker serves the app
HTML for `/admin` and the client routes straight to the admin login.
Admin is gated by its own PIN read from the Worker secret `ADMIN_PIN`
— set it in the Cloudflare dashboard. **Do not invent a PIN, store one
in code, or put one in this file.** If `ADMIN_PIN` is unset, the admin
page shows "admin access isn't set up yet" and nothing else. Admin
sessions are separate from vendor sessions (`admin_sessions` table,
30-day HttpOnly Secure cookie); all admin web actions return 401
without a valid admin session.

Admin capabilities (all mobile-friendly): list all vendors; add a
vendor (name, slug, phone, email, delivery area/zone, e-transfer
email, tagline — slug must be unique); edit a vendor; set/reset a
vendor's PIN; pause/resume a vendor's ordering; deactivate a vendor
(not hard-delete — past orders are kept); see orders across ALL
vendors with vendor name on each order and the same detail view +
payment/fulfilment actions; read the audit log.

The same operations are MCP tools (all bearer-token protected with
the existing `MCP_TOKEN`, 15 tools total): `list_vendors`
(`include_inactive` to see deactivated vendors), `get_menu`,
`place_order` (optional `fulfilment`, `payment_method`),
`list_orders` (filter by `payment_status`, `fulfilment_status`, or
the legacy `status`), `update_order_status` (takes
`payment_status` and/or `fulfilment_status`; the legacy single
`status` still works and maps to both tracks), `delete_order`,
`publish_menu`, `pause_ordering` (per-vendor), `set_vendor_pin`,
`add_vendor`, `update_vendor` (incl. `logo_b64`),
`deactivate_vendor`, `list_all_orders`, `list_audit_log`,
`get_guide`.

## Audit log

Every admin action is recorded in `audit_logs` (id, actor, action,
target_type, target_id, details, created_at) — whether done via MCP
(actor `mcp`) or the web admin page (actor `admin-web`): vendor
added/edited/deactivated, PIN set/reset, ordering paused/resumed,
admin login. Secrets are never logged (no PINs, tokens, or
magic-link tokens in `details`). Read the log from the admin page
("Recent admin activity", newest first) or the `list_audit_log` MCP
tool (optional `limit`, default 50, max 200). A vendor pausing their
own ordering from the Vendor tab is a vendor action, not an admin
action, and is not audited.

## WhatsApp order notifications (official Cloud API)

When an order is placed — web checkout or MCP `place_order` — the
Worker sends a WhatsApp template message to the vendor's phone with
the order details, via the official WhatsApp Business Cloud API
(`POST https://graph.facebook.com/v21.0/{phone-number-id}/messages`).

The send **never fails the order**: the order is stored first, then
the notification is attempted best-effort. If the secrets are
missing, the send is skipped and the order records
`whatsapp_status = "not_configured"`. If the Cloud API call fails,
the order records `whatsapp_status = "failed"` and the order still
succeeds. The Vendor tab shows the status per order (sent / failed
to send / not configured), and `place_order` / `list_orders` return
`whatsapp_status` (and `whatsapp_message_id` when sent).

### Secrets (Worker secrets — never in code or the repo)

- `WHATSAPP_TOKEN` — Cloud API access token (permanent token from
  the Meta app; the temporary token in API Setup expires in 24h).
- `WHATSAPP_PHONE_NUMBER_ID` — the sender phone-number id from the
  Meta app's WhatsApp API Setup.
- `WHATSAPP_TEMPLATE` — template name. Default `hello_world`
  (Meta's built-in test template: no parameters, no approval
  needed). Set to `order_notification` once the custom template
  below is approved.
- `WHATSAPP_TEST_RECIPIENT` — optional: overrides the recipient
  while testing (e.g. your own number, so the test message comes
  to you instead of the vendor).

The recipient defaults to the vendor's phone from the vendor record,
normalized to international format without `+` (a 10-digit North
American number gets a leading `1`, e.g. `778-834-4261` →
`17788344261`).

### Custom template to create in Meta (utility, en_US)

Name: `order_notification_v2` — Template ID `1714830856778682`, submitted Dec 10, ~1:56 PM MST, status **in review** (not yet approved). Set `WHATSAPP_TEMPLATE=order_notification_v2` once it is approved; until then WHATSAPP_TEMPLATE stays unset (hello_world).

Simplified body (order number, customer information and order information only — no confirmation or delivery language; the vendor either delivers or the customer picks up):

```text
A new order has been placed on the Sri Lankan Food Ordering website. Order {{1}}: {{2}}. Customer details: {{3}}. See the vendor page for the full order.
```

Parameters: 1 = order number (e.g. `AMB-1008`), 2 = pack name + total
(e.g. `5-Curries Pack, $65.00`), 3 = customer name + phone + address
(e.g. `Test Customer, 604-555-0100, 1 Test St, Vancouver`).

History: the first version (6 variables, long vendor-facing closing, Template ID `2104821890220419`) was submitted Dec 10 ~1:38 PM and then deleted Dec 10 ~1:46 PM at the user's request (simplify, no confirmation/delivery language). Meta then locked the name `order_notification` for reuse — four submissions failed with "Message template language is being deleted" — so the simplified template was created as `order_notification_v2` instead. The trailing sentence ("See the vendor page for the full order.") is required: Meta's editor rejects a template whose last variable sits at the very end. Before the first submission Meta had shown a "Category does not match" warning, recommending Marketing and saying the template will be rejected — it was submitted as Utility anyway (an order notification is transactional). If review rejects it on category grounds, resubmit with the category Meta asks for.

### Meta setup steps (for the user)

1. **Meta for Developers** (developers.facebook.com) → create an
   app (type: Business) → add the **WhatsApp** product.
2. **WhatsApp → API Setup**: note the test phone number, the
   temporary access token, and the **phone number ID**. The temporary
   token expires in 24 hours — for production, create a permanent
   token: Meta Business Settings → Users → System Users → create a
   system user → add the WhatsApp app as an asset → generate a token
   with the `whatsapp_business_messaging` permission.
3. **Add the vendor as a test recipient**: in API Setup, add the
   vendor's number (`778-834-4261`) to the recipient list and enter
   the confirmation code Meta sends to that number. While the app is
   in development mode, the test number can only message numbers on
   this list.
4. **Create the custom template**: WhatsApp Manager → Account Tools
   → Message Templates → Create template → category **Utility**,
   language **en_US**, name `order_notification`, paste the text
   above → submit for approval (usually minutes to a few hours).
5. **Set the secrets** (from the deploy directory):

   ```sh
   WHATSAPP_TOKEN=<permanent token> \
   WHATSAPP_PHONE_NUMBER_ID=<phone number id> \
   WHATSAPP_TEMPLATE=order_notification \
   python3 deploy.py --db-id 39b3b3e0-c6a0-45b2-89bd-91d3a23a9b86 --only secret
   ```

   For the first test, leave `WHATSAPP_TEMPLATE` unset to use
   `hello_world` (no template approval needed). To receive the test
   message yourself instead of the vendor, add
   `WHATSAPP_TEST_RECIPIENT=<your number>` to the same command.
6. **Test**: place a test order and check the vendor's phone for the
   WhatsApp message and the Vendor tab for "WhatsApp: sent". Test
   before the menu's order deadline (the seeded Ambula menu closes
   Thu 10 Dec, 6 PM PT); after that, publish a test menu with a
   future deadline (`publish_menu`), test against it, then delete
   the test order and test menu so live data starts clean.

### Cost

Utility template messages in North America are US$0.0034 per
delivered message (Meta rate card, effective Oct 1, 2026) — about
half a cent CAD per order. Order notifications are
business-initiated utility templates, so they are charged from the
first one (the 1,000-free-a-month tier applies to service replies,
not to these).

## Verifying a deploy

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://food.prishanfernando.com/
```

Then, with a browser User-Agent (the zone returns 1010 for
bare-library UAs on POSTs):

- `POST /actions` `getDirectory` — all vendors with their current
  deal; `getVendorPage {slug:"ambula"}` — menu, dishes, packs,
  `ordering_open`.
- `GET /admin` serves the app; the client routes to the admin login
  (no Admin tab, no footer link anywhere).
- Vendor sign-in: `loginWithPin` with a wrong PIN returns 401;
  the right PIN returns a session cookie, `whoAmI` returns the
  vendor, and `listOrders` works. Without a session, `listOrders` /
  `adminListVendors` return 401.
- Place a test order, move it through the two tracks — payment
  `awaiting_payment → paid`, fulfilment `received → preparing →
  ready → delivered` (or `picked_up`) — via `updateOrderStatus`
  (`payment_status` / `fulfilment_status` args; the legacy single
  `status` arg still maps to both tracks), then delete it with
  `deleteOrder` so live data starts clean.
- `python3 verify-web.py` (needs `VENDOR_PIN` env — Ambula's PIN)
  runs the full web flow: directory + `/admin` checks, test menu
  with flyer image, exactly-5 enforcement, delivery-without-address
  refused, pickup + cash order, two-track status moves + legacy
  single-status path + an invalid move refused, vendor profile edit
  + logo round trip (reverted), cleanup, and asserts live data is
  clean apart from the example order.
- MCP: `initialize`, `tools/list` (15 tools), a `place_order` round
  trip, `resources/read` on `food-ordering://guide`, admin tools
  (`add_vendor` / `update_vendor` incl. `logo_b64` / `set_vendor_pin` /
  `deactivate_vendor` / `list_all_orders` / `list_audit_log` with an
  audit entry recorded as actor `mcp`), and 401 with no token and
  with a wrong token. `MCP_TOKEN=<token> VENDOR_PIN=<pin> node
  verify-mcp.mjs` runs it (needs the MCP token, which is never stored
  in files).
- Render check: `node render-390.js` (needs `VENDOR_PIN` env and
  `jsdom` — `npm install jsdom` in a scratch dir) loads the live
  homepage in jsdom at a 390px viewport and asserts the vendors
  directory, the `?vendor=ambula` ordering page (vendor header,
  packs, countdown, checkout), the generic vendor login picker with
  the masked full-width PIN, the signed-in vendor dashboard
  (Orders / Publish menu / Profile sections, readable order cards
  with both badges and per-track buttons, order detail, profile +
  share link, publish form), and the `/admin` login form with the
  tabs hidden. Note: `document.body.textContent` also contains the
  inline `<script>` source, so the script scopes text assertions to
  the rendered view containers — a body-text check would pass before
  anything renders.

Note: the seeded Ambula menu is for Friday 11 Dec 2026 with an order
deadline of Thursday 10 Dec, 6 PM PT. If you verify after that
deadline, `placeOrder` correctly refuses — publish a test menu with a
future deadline (`publish_menu`), verify against it, then delete the
test orders and the test menu (`deleteMenu`) so the real menu is
current again.

## Adding a vendor

Admin page → "Add a vendor", or the MCP `add_vendor` tool (name,
slug, phone, email, delivery area, e-transfer email, tagline — the
slug must be unique). Then set the vendor's PIN (`set_vendor_pin`)
and publish their first menu with `publish_menu` (or the Vendor tab's
publish form). The vendor's ordering page is live immediately at
`https://food.prishanfernando.com/?vendor=<slug>` and the vendor
appears in the directory on the home page. Deactivate (don't
hard-delete) a vendor to remove them — their past orders are kept.

## Example order

The seed includes one example order on the Ambula menu,
`AMB-EX-1000` (id 9, `is_example=1`, delivery, e-transfer,
5-Curries Pack, $65.00, customer "Example Customer"), so the vendor
can see what an order looks like. It has an "Example" badge in the
Vendor tab and can be deleted from there (two-tap confirm). Any
"live data is clean" check must ignore `is_example` orders. Never
delete it as part of verification cleanup.

## Publishing next week's menu

Vendor tab → "Publish next week's menu", or the MCP `publish_menu`
tool. The new menu becomes current; the previous active menu is
archived. Orders already placed keep working.

## Template-literal escaping rule (read before editing the page script)

The whole page (HTML + inline JS) lives inside a JS template literal
in `worker.src.js` (`pageHtml()`). The literal eats single backslashes:
`\'` becomes `'`, `\d` becomes `d`, `\s` becomes `s`. So inside the
page script, every regex escape and every escaped quote must be written
with a DOUBLE backslash in the source (`\\d`, `\\s`, `\\'`), so the
served page gets the single backslash. Server-side code (outside the
template) uses single backslashes as normal.

Two bugs from getting this wrong (both Dec 10):
- Morning: `\'` in the template killed the whole inline script → blank
  page. `build.py` now extracts the served inline script and runs
  `node --check` on it — but that only catches syntax errors.
- Afternoon: the three client-side PIN checks were written `/^\d{6}$/`
  (single backslash), so the served page had `/^d{6}$/` and rejected
  every PIN. Fixed by doubling to `/^\\d{6}$/` in the source; verified
  the served regex accepts 248877 and rejects dddddd. `node --check`
  cannot catch this class of bug — after any edit touching a regex or
  escape in the page script, extract the served script (as `build.py`
  does) and check the regex semantics, not just the syntax.
- Evening (same day): a backtick inside the `GUIDE` template literal
  (`` `status` ``) terminated the literal and broke the whole worker
  with `SyntaxError: Unexpected identifier 'status'` at deploy time.
  The GUIDE is a template literal too — never put a backtick inside
  it; use single quotes. `node --check worker.src.js` catches this
  one, so run it (or `build.py`, which runs it via the worker build)
  before deploying.
