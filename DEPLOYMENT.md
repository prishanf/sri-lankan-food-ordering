# Deployment — Sri Lankan Food Ordering

Live site: **https://food.prishanfernando.com/**
Worker: `sri-lankan-food-ordering` · D1: `sri-lankan-food-ordering-db`
Zone: `prishanfernando.com`

## Architecture

Single-file Cloudflare Worker (`worker.src.js` → built `worker.js`),
no npm dependencies, no framework. It serves:

- `GET /` — the mobile-first SPA (inline HTML/CSS/JS, no build step)
- `GET /flyer.jpg` — the vendor's menu flyer (base64-embedded at build)
- `POST /actions` — `{ action, args }` JSON API backed by D1
- `POST /mcp` — Streamable HTTP MCP server (protocol 2025-03-26),
  Bearer-token protected

Data: D1 (SQLite). Tables: `vendors`, `menus`, `dishes`, `packs`,
`orders`, `order_dishes`. The menu date and deadline are data (a `menus`
row), never hardcoded into page logic — a new week is published as a
new menu row. See `schema.sql` and `seed.sql`.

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

## Verifying a deploy

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://food.prishanfernando.com/
```

Then, with a browser User-Agent (the zone returns 1010 for
bare-library UAs on POSTs):

- `POST /actions` `getVendorPage {slug:"ambula"}` — menu, dishes,
  packs, `ordering_open`.
- Place a test order, move it through `awaiting_payment → confirmed →
  ready → delivered` via `updateOrderStatus`, then delete it with
  `deleteOrder` so live data starts clean.
- MCP: `initialize`, `tools/list` (8 tools), a `place_order` round
  trip, `resources/read` on `food-ordering://guide`, and 401 with no
  token and with a wrong token.

Note: the seeded Ambula menu is for Friday 11 Dec 2026 with an order
deadline of Thursday 10 Dec, 6 PM PT. If you verify after that
deadline, `placeOrder` correctly refuses — publish a test menu with a
future deadline (`publish_menu`), verify against it, then delete the
test orders and the test menu (`deleteMenu`) so the real menu is
current again.

## Adding a vendor

Insert a row in `vendors` (slug, name, tagline, phone,
etransfer_email, delivery area/radius/centre), then publish their
first menu with `publish_menu` (or the Vendor tab's publish form).
The UI currently serves the Ambula page at `/`; per-vendor pages
(`/v/<slug>`) are the next step when a second vendor onboards.

## Publishing next week's menu

Vendor tab → "Publish next week's menu", or the MCP `publish_menu`
tool. The new menu becomes current; the previous active menu is
archived. Orders already placed keep working.
