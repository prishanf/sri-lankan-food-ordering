# Sri Lankan Food Ordering — deploy notes (2026-12-10)

## Status: LIVE AND VERIFIED (2026-12-10)

- Live: https://food.prishanfernando.com/ — Worker `sri-lankan-food-ordering`
  (deployment 7b4496573c5042a1861f46f15fd171bf — redeployed Dec 10 with
  WhatsApp order notifications; was cb748f7c8f454770a6809c1985039840),
  D1 `sri-lankan-food-ordering-db` (uuid 39b3b3e0-c6a0-45b2-89bd-91d3a23a9b86).
- MCP: POST https://food.prishanfernando.com/mcp, protocol 2025-03-26,
  8 tools + resource food-ordering://guide, Bearer MCP_TOKEN secret set.
  Token: generated fresh at deploy time; in the parent-agent handoff/report
  only — NOT in any file, memory, or repo.
- Web verification PASSED and MCP verification PASSED (see below).
- Live data is clean: real Ambula Friday Special menu (11 Dec 2026) is the
  current active menu; zero orders. Test orders/menus from verification
  (AMB-1001…AMB-1004, test menus 2–6) were all deleted.

## WhatsApp order notifications (Dec 10, ~19:55 UTC) — deployment 7b4496573c5042a1861f46f15fd171bf

- On every order (web checkout and MCP place_order), after the order is
  stored, the Worker sends a WhatsApp template message to the vendor's
  phone via the official Cloud API
  (POST https://graph.facebook.com/v21.0/{phone-number-id}/messages).
  The send never fails the order: missing secrets -> whatsapp_status
  "not_configured"; API error -> "failed" (recorded on the order).
  The Vendor tab shows the status per order; place_order/list_orders
  return whatsapp_status (+ whatsapp_message_id when sent).
- Config via Worker secrets (never hardcoded/committed): WHATSAPP_TOKEN,
  WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_TEMPLATE (default "hello_world"),
  WHATSAPP_TEST_RECIPIENT (optional override). Recipient defaults to
  the vendor's phone from the vendor record, normalized to
  international format without "+" (10-digit NA -> leading 1).
  Custom template "order_notification" (utility, en_US) with 6 body
  parameters (order number, pack name, total, customer name, customer
  phone, delivery address) — see DEPLOYMENT.md for the exact text and
  the Meta setup steps. deploy.py --only secret now sets any of the
  known secrets present in env (MCP_TOKEN unchanged in behaviour).
- D1 migration applied live: orders gained whatsapp_status (default
  'not_configured') + whatsapp_message_id (migrate-whatsapp.sql;
  schema.sql updated for fresh deploys).
- Verification (Dec 10): verify-web.py PASSED — order AMB-1006 placed
  with whatsapp_status "not_configured" (no secrets set yet), listed
  with the status visible to the vendor, full status flow, test data
  deleted, live data clean, real Dec 11 menu current. (First run died
  mid-verify on a urllib RemoteDisconnected in the test client — the
  confirmed transition had already landed server-side; cleaned up
  manually with curl and re-ran to a full pass.)
- End-to-end WhatsApp send NOT yet tested — no Meta credentials exist
  yet. To test: follow the Meta setup steps in DEPLOYMENT.md (app +
  WhatsApp product, permanent token, vendor as test recipient,
  order_notification template approval), set the secrets, then place a
  test order and check the vendor's phone + Vendor tab "WhatsApp: sent".
  Test before the seeded menu deadline (Thu 10 Dec, 6 PM PT) or publish
  a test menu after it.

## Blank-page fix (Dec 10, ~19:00 UTC) — deployment cb748f7c8f454770a6809c1985039840

- Symptom: two independent browser renders showed only the header
  ("Ambula", tagline, phone) + Order/Vendor nav; everything below blank,
  no menu, no error, Vendor tab unresponsive — while API checks passed.
- Root cause: the page HTML/JS lives inside a JS template literal in
  worker.src.js. Four lines in renderVendor() used a single-backslash
  escape `\'` inside the template (setFilter + setStatus onclick
  handlers, 12 occurrences). The template literal eats `\'`, so the
  served inline script had bare quotes that terminated its strings —
  a JS syntax error (`Unexpected string` at the setFilter line) that
  killed the ENTIRE <script> block: load() never ran, no error card
  rendered (the catch handler is inside the dead script), tabs dead.
  `node --check worker.js` never caught it because it only checks the
  module, not the template-literal HTML.
- Fix (worker.src.js): all 12 `\'` → `\\'` in the template, so the
  served script gets the escaped quotes it needs. Correct `\\'`
  occurrences (week's, vendor's, next week's) were NOT touched.
- build.py now guards against recurrence: it evaluates the pageHtml
  template exactly as the worker does, extracts the SERVED inline
  <script>, and runs node --check on it — the build fails if the
  served script is broken.
- deploy.py: stage_dns crashed on a bare-list envelope (dns-check
  returns r.result, an array, not {"result": [...]}); fixed to accept
  both shapes. Redeploy ran build → upload → dns only (D1 schema/seed
  and the MCP_TOKEN secret untouched; token NOT rotated).
- Verification by RENDER (not API-only): jsdom loaded the live page
  with real fetches — menu, both packs ($65/$90), 7 curries, live
  countdown, delivery check, Place order button, flyer all render;
  clicking 5 dishes shows "5 of 5 picked" and the 6th is refused with
  the exactly-5 notice; Vendor tab responds (Orders (0), pause toggle,
  publish form). Headless Chrome could not be used (the VM's Chromium
  refuses to start: "Hatch WebGL domain policy is required"); jsdom
  executes the real page script against the real live API, which is
  the render check that matters here.

## Verification (both passed, Dec 10)

- Web (verify-web.py): homepage 200 with Ambula + flyer; flyer.jpg 200
  JPEG; menu loads 7 curries + 2 extras, packs $65/$90, ordering open;
  exactly-5 pack enforcement (4-dish order refused); order placed
  (AMB-1003) awaiting_payment, in-zone, placeholder e-transfer shown;
  status flow confirmed → ready → delivered; test order + menu deleted.
- MCP (verify-mcp.mjs): initialize ok, protocol 2025-03-26; tools/list 8/8
  (list_vendors, get_menu, place_order, list_orders, update_order_status,
  publish_menu, pause_ordering, get_guide); guide resource reads (1693
  chars); get_menu 9 dishes / 2 packs; place_order (AMB-1004) round trip
  to delivered; test data deleted; 401 without token and with wrong token.

## Fixes made during the deploy resume (Dec 10)

- d1-apply.py: strip full-line `--` comments before splitting on `;` —
  a semicolon inside the schema.sql header comment broke the batch
  ("near \"a\": syntax error"), so the schema never applied on the first
  deploy attempt. Fixed, schema + seed applied clean.
- build.py: replace ONLY the `const FLYER_B64 = "__FLYER_B64__";`
  assignment, not every occurrence — the blind replace also rewrote the
  flyer guard check, making it compare FLYER_B64 to itself so
  GET /flyer.jpg always 404'd ("Flyer not embedded"). Also changed the
  guard in worker.src.js to a length check (`FLYER_B64.length < 100`).
  Worker shrank 740 KB → 285 KB (b64 embedded once, not 3 times).
- deploy.py: added parse_execute_output() — the `execute` CLI wraps the
  Cloudflare envelope as {"content":[{"text":"<envelope>"}]}, so the old
  bare json.loads(out)["result"] crashed with KeyError in stage_d1
  (create path) and stage_dns. Fixed in all three places.
- worker.src.js: new `activateMenu` web action (archives other active
  menus, sets the given one active). Needed because publishMenu archives
  the previous menu and there was no way back — the verify scripts
  publish a test menu and must restore the real one afterwards.
  activateMenu is a web /actions action only, NOT an MCP tool (MCP stays
  at 8 tools).
- verify-web.py / verify-mcp.mjs: retry loop for urllib's intermittent
  RemoteDisconnected / truncated chunked reads against the Cloudflare
  edge (curl is unaffected); tolerate HTTP 400 action errors (the worker
  returns 400 with {"ok":false}); tolerate already-applied transitions
  and already-deleted rows (a retried non-idempotent request can land
  after the first already applied it); verify scripts now restore the
  real menu via activateMenu after deleting their test menu.
- Secret stage ordering: the MCP_TOKEN secret must be set AFTER the
  Worker exists — the first deploy attempt set it before upload and got
  404 "This Worker does not exist". deploy.py's stage order
  (build → d1 → secret → upload → dns) only works on re-deploy; on a
  fresh deploy, run secret after upload, or re-run --only secret.

## What was built

- Worker: `sri-lankan-food-ordering` (single-file, no dependencies).
  Source `worker.src.js`, built `worker.js` (285 KB, includes the Ambula
  flyer as base64 once). `node --check` passes.
- SPA: mobile-first, Order + Vendor tabs. Pack builder enforces exactly-5
  on the 5-pack; deadline countdown; postal-code delivery check;
  e-transfer checkout with order number; vendor order list with
  awaiting_payment → confirmed → ready → delivered; pause toggle;
  publish-menu form.
- D1 schema (`schema.sql`): vendors, menus, dishes, packs, orders,
  order_dishes. Seed (`seed.sql`): Ambula, Friday Special 11 Dec 2026,
  deadline Thu 10 Dec 6:00 PM PT, 7 curries + 2 extras, packs $65/$90.
- MCP: POST /mcp, protocol 2025-03-26, 8 tools (list_vendors, get_menu,
  place_order, list_orders, update_order_status, publish_menu,
  pause_ordering, get_guide) + resource food-ordering://guide.
  Bearer MCP_TOKEN secret. Token generated Dec 10 — see the parent-agent
  handoff/report for this task; it is NOT in any file, memory, or repo.
- Deploy tooling: `build.py`, `deploy.py` (stages: build, d1, secret,
  upload, dns), `d1-apply.py`, `verify-web.py`, `verify-mcp.mjs`.
  Worker upload is chunked via D1 staging (gzip+b64, ~252K chars,
  9 chunks) — same pattern as goal-setting-system.
- GitHub snapshot staged at
  `~/workspace/github-snapshots/sri-lankan-food-ordering/` (13 files;
  `flyer.jpg` excluded as binary, `flyer.jpg.b64` included instead —
  `build.py` reads it when `flyer.jpg` is absent). The snapshot was
  re-synced Dec 10 after the fixes above, so it matches the live code.

## Blockers (resolved Dec 10)

- Cloudflare `execute` approvals had timed out three times; the user
  approved them live during the resume run and the deploy went through.
- GitHub repo: created empty in the browser Dec 10
  (prishanf/sri-lankan-food-ordering); the push of the staged snapshot
  is a separate track (parent agent) — the snapshot now matches live.
- The first D1-create call was interrupted by a service restart; the
  resume confirmed via D1 list that no `sri-lankan-food-ordering-db`
  existed, then created it (uuid 39b3b3e0-c6a0-45b2-89bd-91d3a23a9b86).

## Notes

- Seeded menu deadline is Thu 10 Dec 6 PM PT. If the deploy lands
  after that, the page correctly shows orders closed; the verify
  scripts publish a future test menu, verify against it, then delete
  the test orders + test menu so live data starts clean.
- Placeholder: seed `etransfer_email` is `vendor-etransfer@example.com`
  — replace with the vendor's real address before real orders.
- Vendor login is live (Dec 10, deployment
  ef61518d55a74ffb8e8c3508f9b199f2): PIN per vendor (salted SHA-256
  hash only) + magic link via Resend. Vendor actions 401 without a
  session. `verify-web.py` needs `VENDOR_PIN` env; `verify-mcp.mjs`
  needs `MCP_TOKEN` + `VENDOR_PIN`. First PIN for a vendor is set by
  writing the hash directly to D1 (no session exists yet to call
  `setVendorPin`); afterwards rotate via MCP `set_vendor_pin`.
- Super-admin is live (same deployment): admin page behind the
  `ADMIN_PIN` Worker secret (never in code/files); test with a
  temporary PIN via `deploy.py --only secret`, then remove it with
  `deploy.py --delete-secret ADMIN_PIN` and confirm the page reports
  not-set-up. Admin actions are audited in `audit_logs`
  (actor `mcp` / `admin-web`, no secrets in details).
- Example order `AMB-EX-1000` (id 9, `is_example=1`) stays live on
  purpose. Any "live data is clean" check must ignore `is_example`
  orders. Never delete it in verification cleanup.
- WhatsApp sends started failing Dec 10 ~15:05 MST (orders
  AMB-1010/1011/1012 `whatsapp_status` "failed"; AMB-1007/1008 had
  sent earlier the same day). Send code untouched by the rebuild;
  likely the temporary WHATSAPP_TOKEN stopped working. The 3:23 PM
  template check must not assume "sent". Fix: fresh token (or a
  permanent system-user token) in Meta for Developers, then re-set
  the `WHATSAPP_TOKEN` secret.
- Zone: prishanfernando.com `827822c966d958e1aa7247a408795e17`;
  account `a956515a028afa1a9a77c0dc9c3ed165`.

## UI rebuild — vendors directory, generic login, two-track statuses (Dec 10, ~16:38 MST) — deployment 9dbffda853664be2af0ee7b84106fd89

- Home page is now the vendors directory (GET /): logo, tagline, current
  deal (menu label, packs + prices, order deadline) per vendor.
  Each vendor's ordering page is `?vendor=<slug>`
  (e.g. https://food.prishanfernando.com/?vendor=ambula).
- Vendor login is generic: pick your business from the list, then PIN
  (full-width, masked) or magic link. PIN input fixed by adding
  `input[type=password]` to the CSS input selector.
- Vendor dashboard has three sections: Orders / Publish menu / Profile.
  Profile edits name/tagline/phone/email/etransfer/delivery area/centre
  + logo upload; shareable ordering link with a copy button.
- Order status split into two tracks: `payment_status`
  (awaiting_payment -> paid, cancelled/refunded) and
  `fulfilment_status` (received -> preparing -> ready -> delivered /
  picked_up, cancelled). Migrations applied to live D1 before deploy:
  `migrate-order-status-v2.sql` (columns + backfill from old status),
  `migrate-vendor-v3.sql` (`vendors.logo_b64`). Old `orders.status`
  kept and derived from the tracks. MCP `update_order_status` takes
  `payment_status` and/or `fulfilment_status`; legacy single `status`
  still maps to both tracks. `list_orders` / `list_all_orders` filter
  by the new fields; `update_vendor` takes `logo_b64`.
- Admin only at `https://food.prishanfernando.com/admin` — no Admin
  tab, no footer link. New actions: `getDirectory`, `whoAmI`,
  `getMyVendor`, `updateVendorProfile`.
- Deploy note: first upload failed with `SyntaxError: Unexpected
  identifier 'status'` — a backtick inside the GUIDE template literal
  (`` `status` ``) terminated the literal. Fixed (single quotes) and
  redeployed; `node --check worker.src.js` catches this class.
- Verification: `verify-web.py` PASSED (directory + /admin checks,
  two-track moves, legacy path, invalid move refused, profile + logo
  round trip reverted, cleanup); `render-390.js` PASSED (44 checks in
  jsdom at 390px: directory, vendor page, login picker + masked PIN,
  dashboard sections + order cards + per-track buttons, detail view,
  profile + share link, publish form, /admin login with tabs hidden).
  `verify-mcp.mjs` updated for the new model but NOT run (needs the
  MCP token, never stored in files).
- Live data clean: real Ambula Friday Special menu (11 Dec 2026)
  current; only the example order AMB-EX-1000 remains. Test orders
  AMB-1014…AMB-1018 and test menus 11–12 deleted.
- WhatsApp: test orders show `whatsapp_status` "failed" — the
  temporary WHATSAPP_TOKEN expired ~4:59 PM MST Dec 10. Orders still
  succeed. Still needs a permanent system-user token for production.
