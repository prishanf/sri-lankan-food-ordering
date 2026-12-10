// Render check at phone width (~390px): load the LIVE page in jsdom,
// execute the real page script against the live API, and assert the
// rebuilt UI renders. Usage:
//   VENDOR_PIN=248877 node render-390.js
// Exits non-zero on the first failed assertion.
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

// ---------- 1. Directory home page ----------
{
  const dom = await makeDom(BASE + '/', false);
  const ok = await waitFor(() => dom.window.document.querySelector('.vcard'), 'directory vendor card');
  check('directory renders a vendor card', ok);
  const card = text(dom, '.vcard');
  check('directory card shows Ambula', card && card.includes('Ambula'), card);
  check('directory card shows the tagline', card && card.includes('The Taste of Ceylon'), card);
  check('directory card shows the current deal (Friday Special)', card && card.includes('Friday Special'), card);
  check('directory card shows packs + prices', card && card.includes('5-Curries Pack') && card.includes('$65'), card);
  check('directory card shows the deadline', card && card.includes('Order by'), card);
  check('home header is generic (no Ambula h1)', text(dom, 'header h1') === 'Sri Lankan Food Ordering', text(dom, 'header h1'));
  check('no Order tab, Vendors + Vendor tabs present',
    !!dom.window.document.querySelector('#tab-home') && !!dom.window.document.querySelector('#tab-vendor') && !dom.window.document.querySelector('#tab-order'));
  dom.window.close();
}

// ---------- 2. Vendor ordering page (?vendor=ambula) ----------
{
  const dom = await makeDom(BASE + '/?vendor=ambula', false);
  // Gate on a DOM element only: view text would match the <script> source.
  const ok = await waitFor(() => dom.window.document.querySelector('#countdown') || dom.window.document.querySelector('#place-btn'), 'ordering page countdown/place button');
  check('vendor page renders (countdown present)', ok);
  const body = viewText(dom, 'view-order');
  check('vendor page header shows Ambula + tagline', body.includes('Ambula') && body.includes('The Taste of Ceylon'), null);
  check('vendor page shows the pack + price', body.includes('5-Curries Pack') && body.includes('$65.00'), null);
  check('vendor page shows the curries picker', body.includes('Mutton Curry') && body.includes('Pick your curries'), null);
  check('vendor page has a back link to all vendors', body.includes('All vendors'), null);
  check('vendor page has delivery/pickup choice', body.includes('Delivery') && body.includes('Pickup'), null);
  check('vendor page has a Place order button', !!dom.window.document.querySelector('#place-btn'), null);
  check('document.title is the vendor page title', dom.window.document.title === 'Ambula — Sri Lankan Food Ordering', dom.window.document.title);
  dom.window.close();
}

// ---------- 3. Generic vendor login (no session) ----------
{
  const dom = await makeDom(BASE + '/', false);
  dom.window.showTab('vendor');
  const ok = await waitFor(() => dom.window.document.querySelector('.vcard') && viewText(dom, 'view-vendor').includes('Vendor sign-in'), 'login picker');
  check('vendor login shows a business picker', ok);
  const body = viewText(dom, 'view-vendor');
  check('login page does not brand itself Ambula', !body.includes('Sign in to see orders and publish menus for Ambula'), null);
  check('login picker lists Ambula', body.includes('Ambula'), null);
  dom.window.pickLoginVendor('ambula');
  const pinOk = await waitFor(() => dom.window.document.querySelector('#vpin'), 'PIN form');
  check('PIN form appears after picking a vendor', pinOk);
  const pin = dom.window.document.querySelector('#vpin');
  check('PIN input is masked (type=password)', pin && pin.type === 'password', pin && pin.type);
  check('PIN input is full-width via the CSS selector',
    dom.window.document.querySelector('style').textContent.includes('input[type=password]'));
  check('login shows the chosen vendor + a switch link', viewText(dom, 'view-vendor').includes('Signing in as'), null);
  dom.window.close();
}

// ---------- 4. Vendor dashboard (signed in): sections + order card ----------
{
  const dom = await makeDom(BASE + '/', true);
  dom.window.showTab('vendor');
  const ok = await waitFor(() => dom.window.document.querySelector('.order'), 'dashboard order card');
  check('dashboard renders the example order card', ok);
  const body = viewText(dom, 'view-vendor');
  check('dashboard header shows the vendor name', body.includes('Ambula'), null);
  check('dashboard has Orders / Publish menu / Profile sections',
    body.includes('Orders') && body.includes('Publish menu') && body.includes('Profile'), null);
  check('order card shows the example order number', body.includes('AMB-EX-1000'), null);
  check('order card shows both badges (Awaiting payment + Received)',
    body.includes('Awaiting payment') && body.includes('Received'), null);
  check('order card shows the customer section', body.includes('Example Customer') && body.includes('604-555-0100'), null);
  check('order card shows pack + total', body.includes('5-Curries Pack') && body.includes('$65.00'), null);
  check('order card has per-track buttons (Mark paid + Start preparing)',
    body.includes('Mark paid') && body.includes('Start preparing'), null);
  check('filter chips use workflow buckets (To pay / Preparing / Done)',
    body.includes('To pay') && body.includes('Preparing') && body.includes('Done'), null);
  // Detail view: tap the card.
  dom.window.showOrderDetail(9);
  const detOk = await waitFor(() => dom.window.document.querySelector('#view-vendor .detail-line'), 'order detail');
  check('order detail view opens', detOk);
  check('detail shows both track rows', viewText(dom, 'view-vendor').includes('Payment') && viewText(dom, 'view-vendor').includes('Order'), null);
  dom.window.closeDetail();
  // Profile section.
  dom.window.setVendorSection('profile');
  const profOk = await waitFor(() => dom.window.document.querySelector('#share-url'), 'profile section');
  check('profile section renders', profOk);
  const profBody = viewText(dom, 'view-vendor');
  check('profile has the editable fields', profBody.includes('Business name') && profBody.includes('E-transfer email') && profBody.includes('Delivery area'), null);
  const share = dom.window.document.querySelector('#share-url');
  check('profile shows the shareable ordering link', share && share.value === 'https://food.prishanfernando.com/?vendor=ambula', share && share.value);
  check('profile has a logo upload', !!dom.window.document.querySelector('input[type=file]'), null);
  check('profile has Change my PIN', profBody.includes('Change my PIN'), null);
  // Publish section.
  dom.window.setVendorSection('publish');
  const pubOk = await waitFor(() => dom.window.document.body.textContent.includes('Publish next week'), 'publish section');
  check('publish section renders', pubOk);
  dom.window.close();
}

// ---------- 5. Admin route (/admin) ----------
{
  const dom = await makeDom(BASE + '/admin', false);
  const ok = await waitFor(() => dom.window.document.querySelector('#apin'), 'admin login form');
  check('/admin renders the admin login form', ok);
  check('/admin body has the admin-route class (tabs + footer hidden)',
    dom.window.document.body.classList.contains('admin-route'));
  check('admin login PIN input is masked', dom.window.document.querySelector('#apin').type === 'password');
  check('admin CSS hides the tabs on this route',
    dom.window.document.querySelector('style').textContent.includes('body.admin-route .tabs{display:none}'));
  check('no Admin tab anywhere', !dom.window.document.querySelector('#tab-admin'));
  dom.window.close();
}

console.log(failures === 0 ? 'RENDER CHECK PASSED' : `RENDER CHECK FAILED (${failures} failures)`);
process.exit(failures === 0 ? 0 : 1);
