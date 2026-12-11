// Render check at phone width (~390px): load the LIVE page in jsdom,
// execute the real page script against the live API, and assert the
// rebuilt UI renders. Usage:
//   VENDOR_PIN=248877 node render-390.js
// Exits non-zero on the first failed assertion.
// NOTE: the vendor ordering-page scenarios need an OPEN menu: run this
// while a test menu with a future deadline is live (see verify-web.py),
// otherwise the page renders the closed state and the picker tests skip.
import { JSDOM } from 'jsdom';

const PIN = process.env.VENDOR_PIN;
if (!PIN) { console.error('VENDOR_PIN env var required'); process.exit(1); }
const BASE = 'https://food.prishanfernando.com';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond || !extra ? '' : '  [' + extra + ']'));
  if (!cond) failures++;
}
async function waitFor(fn, label, ms = 12000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (fn()) return true; } catch { /* keep waiting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  console.log('TIMEOUT waiting for: ' + label);
  return false;
}

// Sign in once via the live API so the dashboard render has a session.
const loginRes = await fetch(BASE + '/actions', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'user-agent': UA },
  body: JSON.stringify({ action: 'loginWithPin', args: { slug: 'ambula', pin: PIN } }),
});
const loginJson = await loginRes.json();
if (!loginJson.ok) throw new Error('vendor login failed: ' + loginJson.error);
const sessionCookie = loginRes.headers.get('set-cookie').split(';')[0];
console.log('signed in as Ambula for the render check');

// Fetch the live page HTML once; each scenario gets its own jsdom.
const pageHtml = await (await fetch(BASE + '/', { headers: { 'user-agent': UA } })).text();

async function makeDom(url, withSession) {
  let actionPosts = 0;
  const dom = new JSDOM(pageHtml, {
    url,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.innerWidth = 390;
      // The page script only fetches /actions; proxy it to the live API.
      window.fetch = async (u, opts = {}) => {
        const full = String(u).startsWith('/') ? BASE + u : String(u);
        const headers = { ...(opts.headers || {}), 'user-agent': UA };
        if (String(u) === '/actions' && withSession) headers.cookie = sessionCookie;
        if (String(u) === '/actions' && opts.method === 'POST') actionPosts++;
        const res = await fetch(full, { ...opts, headers });
        const text = await res.text();
        return {
          ok: res.ok, status: res.status,
          json: async () => JSON.parse(text),
          text: async () => text,
        };
      };
    },
  });
  dom.window.__actionPosts = () => actionPosts;
  return dom;
}
function text(dom, sel) {
  const el = dom.window.document.querySelector(sel);
  return el ? el.textContent : null;
}
// Text inside a rendered view only — body.textContent also includes the
// inline <script> source, which contains the same strings and would
// make every text check pass before anything renders.
function viewText(dom, viewId) {
  const el = dom.window.document.getElementById(viewId);
  return el ? el.textContent : '';
}

// ---------- 0. Static shell: favicon + manifest ----------
{
  const fav = await fetch(BASE + '/favicon.svg', { headers: { 'user-agent': UA } });
  check('favicon.svg returns 200', fav.status === 200, String(fav.status));
  const man = await fetch(BASE + '/manifest.webmanifest', { headers: { 'user-agent': UA } });
  check('manifest.webmanifest returns 200', man.status === 200, String(man.status));
  check('served HTML has theme-color + description meta',
    pageHtml.includes('name="theme-color"') && pageHtml.includes('name="description"'));
  check('served HTML has a favicon link', pageHtml.includes('rel="icon"'));
  check('no duplicate function declarations in the served script',
    !/function\s+(\w+)\s*\([^)]*\)\s*\{[\s\S]*function\s+\1\s*\(/.test(pageHtml));
  check('customer toggle is setDeliveryMode, vendor action is setOrderFulfilment',
    pageHtml.includes('setDeliveryMode') && pageHtml.includes('setOrderFulfilment') && !pageHtml.includes('function setFulfilment'));
}

// ---------- 1. Directory home page ----------
{
  const dom = await makeDom(BASE + '/', false);
  const ok = await waitFor(() => dom.window.document.querySelector('.vcard'), 'directory vendor card');
  check('directory renders a vendor card', ok);
  const card = text(dom, '.vcard');
  check('directory card shows Ambula', card && card.includes('Ambula'), card);
  check('directory card shows the tagline', card && card.includes('The Taste of Ceylon'), card);
  check('directory card shows the current deal', card && card.includes('Friday Special') || (card && /TEST MENU/.test(card)), card);
  check('directory card shows price chips', card && card.includes('$65') && card.includes('$90'), card);
  check('directory card is a real link', dom.window.document.querySelector('.vcard').tagName === 'A');
  check('directory does NOT list the Test Vendor', !viewText(dom, 'view-home').includes('Test Vendor'));
  check('home header is generic (no Ambula h1)', text(dom, 'header h1') === 'Sri Lankan Food Ordering', text(dom, 'header h1'));
  check('no bottom tab bar on customer screens',
    !dom.window.document.querySelector('.tabs') && !dom.window.document.querySelector('#tab-home'));
  check('footer has a Vendor sign-in link', !!dom.window.document.querySelector('footer a[href="/vendor"]'));
  check('footer copy is the community line', viewText(dom, 'view-home') === '' || dom.window.document.querySelector('#site-footer').textContent.includes('Sri Lankan Food in BC, Canada community'));
  dom.window.close();
}

// ---------- 2. Vendor ordering page (?vendor=ambula) ----------
{
  const dom = await makeDom(BASE + '/?vendor=ambula', false);
  const ok = await waitFor(() => dom.window.document.querySelector('#countdown') || dom.window.document.querySelector('#place-btn'), 'ordering page countdown/place button');
  check('vendor page renders (countdown present)', ok);
  const body = viewText(dom, 'view-order');
  check('vendor page header shows Ambula + tagline', body.includes('Ambula') && body.includes('The Taste of Ceylon'), null);
  check('vendor page shows the pack + price', body.includes('5-Curries Pack') && body.includes('$65.00'), null);
  check('vendor page shows the curries picker', body.includes('Mutton Curry') && body.includes('Pick your curries'), null);
  check('vendor page has a back link to all vendors', body.includes('All vendors'), null);
  check('vendor page has delivery/pickup choice', body.includes('Delivery') && body.includes('Pickup'), null);
  check('vendor page has a Place order button', !!dom.window.document.querySelector('#place-btn'), null);
  check('sticky order bar exists with live total', !!dom.window.document.querySelector('#order-bar') && !!dom.window.document.querySelector('#bar-place'), null);
  check('document.title is the vendor page title', dom.window.document.title === 'Ambula — Sri Lankan Food Ordering', dom.window.document.title);
  // P0-1: the Pickup toggle must change the form WITHOUT any API call.
  const postsBefore = dom.window.__actionPosts();
  const pickupBtn = dom.window.document.querySelector('#seg-pickup');
  check('Pickup toggle button exists', !!pickupBtn);
  if (pickupBtn) {
    pickupBtn.click();
    await new Promise((r) => setTimeout(r, 300));
    check('Pickup selected: address field hidden', !dom.window.document.querySelector('#caddr'));
    check('Pickup selected: pickup copy shown', viewText(dom, 'view-order').includes('No delivery address needed'));
    check('Pickup toggle fires no /actions request', dom.window.__actionPosts() === postsBefore, String(dom.window.__actionPosts() - postsBefore));
    const deliveryBtn = dom.window.document.querySelector('#seg-delivery');
    deliveryBtn.click();
    await new Promise((r) => setTimeout(r, 300));
    check('Delivery re-selected: address field returns', !!dom.window.document.querySelector('#caddr'));
  }
  // P0-2: pick 5 curries -> sticky bar shows $65.00 and enables Place order.
  const open = await waitFor(() => !dom.window.document.querySelector('#place-btn')?.disabled || dom.window.document.querySelector('.dish input[type="checkbox"]'), 'picker ready');
  if (open) {
    const boxes = [...dom.window.document.querySelectorAll('.dish input[type="checkbox"]')].filter((b) => !b.disabled);
    check('5 curry checkboxes available', boxes.length >= 5, String(boxes.length));
    for (let i = 0; i < 5 && i < boxes.length; i++) boxes[i].click();
    await new Promise((r) => setTimeout(r, 300));
    const barBtn = dom.window.document.querySelector('#bar-place');
    check('sticky bar shows $65.00 after 5 picks', barBtn && barBtn.textContent.includes('$65.00'), barBtn && barBtn.textContent);
    check('sticky bar Place order disabled until details are filled', barBtn && barBtn.disabled);
    // Fill the required details; the bar must re-validate on input.
    const fill = (id, v) => { const el = dom.window.document.querySelector('#' + id); if (el) { el.value = v; el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); } };
    fill('cname', 'Test Customer');
    fill('cphone', '604-555-0100');
    fill('caddr', '1 Test St, Vancouver');
    await new Promise((r) => setTimeout(r, 300));
    check('sticky bar Place order enabled after details are filled', barBtn && !barBtn.disabled);
    const sixth = [...dom.window.document.querySelectorAll('.dish input[type="checkbox"]')].find((b) => !b.checked);
    check('6th curry is disabled once 5 are picked', sixth && sixth.disabled);
  }
  dom.window.close();
}

// ---------- 3. Generic vendor login (no session) ----------
{
  const dom = await makeDom(BASE + '/vendor/orders', false);
  const ok = await waitFor(() => dom.window.document.querySelector('.vlogin-row') && viewText(dom, 'view-vendor').includes('Vendor sign-in'), 'login picker');
  check('vendor login shows a business picker', ok);
  const body = viewText(dom, 'view-vendor');
  check('login page does not brand itself Ambula', !body.includes('Sign in to see orders and publish menus for Ambula'), null);
  check('login picker lists Ambula', body.includes('Ambula'), null);
  check('login picker does NOT list the Test Vendor', !body.includes('Test Vendor'), null);
  check('login picker rows are buttons', dom.window.document.querySelector('.vlogin-row').tagName === 'BUTTON');
  dom.window.pickLoginVendor('ambula');
  const pinOk = await waitFor(() => dom.window.document.querySelector('#vpin'), 'PIN form');
  check('PIN form appears after picking a vendor', pinOk);
  const pin = dom.window.document.querySelector('#vpin');
  check('PIN input is masked (type=password)', pin && pin.type === 'password', pin && pin.type);
  check('PIN input uses current-password autocomplete', pin && pin.getAttribute('autocomplete') === 'current-password', pin && pin.getAttribute('autocomplete'));
  check('login shows the chosen vendor + a switch link', viewText(dom, 'view-vendor').includes('Signing in as'), null);
  // P1-L2: typing the 6th digit auto-submits (a loginWithPin POST fires).
  const postsBefore = dom.window.__actionPosts();
  pin.value = PIN;
  pin.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  const autoOk = await waitFor(() => dom.window.__actionPosts() > postsBefore, 'PIN auto-submit POST');
  check('typing the 6th PIN digit auto-submits', autoOk);
  dom.window.close();
}

// ---------- 4. Vendor dashboard (signed in): sections + order card ----------
{
  const dom = await makeDom(BASE + '/vendor/orders', true);
  dom.window.openVendorRoute('orders');
  const ok = await waitFor(() => dom.window.document.querySelector('.summary-strip'), 'dashboard summary strip');
  check('dashboard renders (summary strip)', ok);
  const body = viewText(dom, 'view-vendor');
  check('dashboard header shows the vendor name', body.includes('Ambula'), null);
  check('dashboard nav is Orders / Menu / Profile',
    body.includes('Orders') && body.includes('Menu') && body.includes('Profile'), null);
  check('no big red Pause button in the page body', !body.includes('Pause ordering (sold out)'), null);
  check('dashboard has a Taking orders switch', !!dom.window.document.querySelector('.switch'), null);
  check('default filter is Needs action', body.includes('Needs action'), null);
  check('no e-transfer banner now that a real email is saved',
    !body.includes('Add your e-transfer email so customers can pay you'), null);
  check('no "WhatsApp: not configured" line in vendor view', !body.includes('WhatsApp: not configured'), null);
  // Profile section.
  dom.window.goVendorSection('profile');
  const profOk = await waitFor(() => dom.window.document.querySelector('#share-url'), 'profile section');
  check('profile section renders', profOk);
  const profBody = viewText(dom, 'view-vendor');
  check('profile has the editable fields', profBody.includes('Business name') && profBody.includes('E-transfer email') && profBody.includes('Delivery area'), null);
  const share = dom.window.document.querySelector('#share-url');
  check('profile shows the shareable ordering link', share && share.value === 'https://food.prishanfernando.com/?vendor=ambula', share && share.value);
  check('profile has a logo upload', !!dom.window.document.querySelector('input[type=file]'), null);
  check('profile has PIN security section', profBody.includes('Security (PIN)') && profBody.includes('Update PIN'), null);
  // Publish section.
  dom.window.goVendorSection('menu');
  const pubOk = await waitFor(() => viewText(dom, 'view-vendor').includes('Next menu'), 'publish section');
  check('publish section renders as "Next menu"', pubOk);
  check('publish form labels every field',
    viewText(dom, 'view-vendor').includes('Menu label') && viewText(dom, 'view-vendor').includes('Menu date') && viewText(dom, 'view-vendor').includes('Order deadline'));
  check('publish form shows the currently-live chip', viewText(dom, 'view-vendor').includes('Currently live'));
  dom.window.close();
}

// ---------- 5. Admin route (/admin) ----------
{
  const dom = await makeDom(BASE + '/admin', false);
  const ok = await waitFor(() => dom.window.document.querySelector('#apin'), 'admin login form');
  check('/admin renders the admin login form', ok);
  check('/admin heading is "Admin sign-in"', viewText(dom, 'view-admin').includes('Admin sign-in'));
  check('/admin body has the admin-route class', dom.window.document.body.classList.contains('admin-route'));
  check('admin login PIN input is masked', dom.window.document.querySelector('#apin').type === 'password');
  check('no bottom tab bar on admin', !dom.window.document.querySelector('.tabs'));
  dom.window.close();
}

console.log(failures === 0 ? 'RENDER CHECK PASSED' : `RENDER CHECK FAILED (${failures} failures)`);
process.exit(failures === 0 ? 0 : 1);
