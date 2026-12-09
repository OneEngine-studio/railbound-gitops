// Integration test of store-only sign-in and coin purchases (Stripe through the OneEngine Platform API) against a LOCAL Nakama
// and a LOCAL Platform API. Throwaway accounts only; Stripe itself is a local stand-in, the webhook is signed here.
// How to run:
//   Platform API: ALLOW_DEV_LOGIN=true, STRIPE_SECRET_KEY=sk_test_..., STRIPE_WEBHOOK_SECRET=<WHSEC below>, STRIPE_API_URL=<a mock
//     that answers POST /v1/checkout/sessions with {id, url}>, PLATFORM_SERVICE_KEY shared with Nakama
//   Nakama 3.37 as in store-test.js, plus runtime.env STORE_ONLY=true
//   WHSEC=<the webhook secret> node payments-test.js
const crypto = require('crypto');
const HOST = 'http://localhost:17350', SERVER_KEY = 'testkey';
const STORE = process.env.STORE || 'http://127.0.0.1:18080';
const WHSEC = process.env.WHSEC || 'whsec_localqa_not_a_real_secret';
let pass = 0, fail = 0;
const check = (name, ok, extra) => { (ok ? pass++ : fail++); console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  -> ' + JSON.stringify(extra))); };
const tag = Date.now().toString(36);
const basic = { Authorization: 'Basic ' + Buffer.from(SERVER_KEY + ':').toString('base64'), 'Content-Type': 'application/json' };

async function storeUser(name) {
  const email = `${name.replace(/\W/g, '').toLowerCase()}-${Math.random().toString(36).slice(2, 7)}-${tag}@example.com`;
  const b = await (await fetch(`${STORE}/v1/dev/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, displayName: name }) })).json();
  if (!b.accessToken) throw new Error('store sign-in failed: ' + JSON.stringify(b));
  await fetch(`${STORE}/v1/library/railbound/claim`, { method: 'POST', headers: { Authorization: 'Bearer ' + b.accessToken } });
  return { name, storeToken: b.accessToken, storeId: b.userId || (b.user && b.user.userId) };
}
const storeApi = async (su, method, path, body) => {
  const r = await fetch(`${STORE}${path}`, { method, headers: { Authorization: 'Bearer ' + su.storeToken, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const ticket = async (su) => (await storeApi(su, 'POST', '/v1/launch-tickets', { productId: 'railbound', deviceId: 'pay-test-device-' + tag })).body.ticket;

function session(b) {
  if (!b || !b.token) return { error: b };
  const p = JSON.parse(Buffer.from(b.token.split('.')[1], 'base64url').toString());
  return { token: b.token, uid: p.uid, username: p.usn };
}
async function auth(kind, id, create = true) {
  const r = await fetch(`${HOST}/v2/account/authenticate/${kind}?create=${create}`, { method: 'POST', headers: basic, body: JSON.stringify(kind === 'email' ? { email: id, password: 'PayTest-' + tag + '-pw' } : { id }) });
  const b = await r.json();
  return Object.assign(session(b), { httpStatus: r.status, message: b.message });
}
async function api(user, method, path, body) {
  const r = await fetch(`${HOST}${path}`, { method, headers: { Authorization: 'Bearer ' + user.token, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text(); let b; try { b = JSON.parse(t); } catch (e) { b = t; }
  return { status: r.status, body: b };
}
async function rpc(user, id, obj) {
  const r = await api(user, 'POST', `/v2/rpc/${id}`, JSON.stringify(obj || {}));
  return r.body && r.body.payload ? JSON.parse(r.body.payload) : { httpStatus: r.status, body: r.body };
}
async function webhook(event, secret = WHSEC) {
  const raw = JSON.stringify(event), t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  const r = await fetch(`${STORE}/v1/payments/webhooks/stripe`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${t},v1=${v1}` }, body: raw });
  return r.status;
}
const completed = (orderId, sessionId, amount, paid = 'paid') => ({ id: 'evt_' + crypto.randomBytes(8).toString('hex'), type: 'checkout.session.completed',
  data: { object: { id: sessionId, client_reference_id: orderId, amount_total: amount, currency: 'usd', payment_status: paid } } });

(async () => {
  // ================= store-only sign-in
  const S = await storeUser('Coin Buyer');
  const A = await auth('custom', await ticket(S));
  check('a launch ticket signs in (store-only server)', !!A.token, A);
  const dev = await auth('device', `pay-test-guest-${tag}-xxxxxxxx`);
  check('a new guest (device) account is refused', !dev.token && dev.httpStatus >= 400, dev);
  const mail = await auth('email', `pay-test-${tag}@example.com`);
  check('an email account is refused', !mail.token && mail.httpStatus >= 400, mail);
  const link = await api(A, 'POST', '/v2/account/link/device', { id: `pay-test-link-${tag}-xxxxxxxx` });
  const linked = await auth('device', `pay-test-link-${tag}-xxxxxxxx`, false);
  check('the device of a store account still signs in (the game\'s saved sign-in)', link.status === 200 && linked.uid === A.uid, { link: link.status, linked });

  // ================= the store name is the in-game name, and follows a rename in the store
  let acc = await api(A, 'GET', '/v2/account');
  check('the display name is the store name', acc.body.user.display_name === 'Coin Buyer', acc.body.user.display_name);
  const ren = await storeApi(S, 'PATCH', '/v1/me', { displayName: 'Coin King' });
  const A2 = await auth('custom', await ticket(S));
  acc = await api(A2, 'GET', '/v2/account');
  check('a store rename reaches the game at the next sign-in', ren.status === 200 && A2.uid === A.uid && acc.body.user.display_name === 'Coin King', { ren: ren.status, name: acc.body.user.display_name });

  // ================= coin packs
  const packs = await rpc(A, 'railbound_coin_packs');
  check('4 coin packs, payments on', packs.status === 'ok' && packs.enabled && packs.packs.length === 4, packs);
  const pack = packs.packs.find((p) => p.id === 'coins_2200');
  check('the 2,200 pack costs 9.99 USD', pack && pack.coins === 2200 && pack.amountCents === 999 && pack.currency === 'usd', pack);
  const before = (await rpc(A, 'railbound_profile')).profile.coins;

  const bad = await rpc(A, 'railbound_coin_checkout', { packId: 'coins_999999' });
  check('an unknown pack is refused', bad.status !== 'ok' && !bad.url, bad);
  const co = await rpc(A, 'railbound_coin_checkout', { packId: 'coins_2200' });
  check('checkout opens a Stripe page', co.status === 'ok' && /^https:\/\/checkout\.stripe\.com\//.test(co.url) && /^ord_[a-f0-9]{32}$/.test(co.orderId), co);
  const sessionId = co.url.split('/').pop();

  let claim = await rpc(A, 'railbound_claim_purchases');
  check('nothing is delivered before Stripe says paid', claim.delivered.length === 0 && claim.profile.coins === before, claim.delivered);
  check('an unsigned webhook is refused', (await webhook(completed(co.orderId, sessionId, 999), 'whsec_wrong')) === 400, null);
  await webhook(completed(co.orderId, sessionId, 1));
  claim = await rpc(A, 'railbound_claim_purchases');
  check('a webhook with the wrong amount pays nothing', claim.delivered.length === 0, claim.delivered);
  await webhook(completed(co.orderId, sessionId, 999, 'unpaid'));
  claim = await rpc(A, 'railbound_claim_purchases');
  check('an unpaid session pays nothing', claim.delivered.length === 0, claim.delivered);

  check('the signed, paid webhook is accepted', (await webhook(completed(co.orderId, sessionId, 999))) === 200, null);
  check('and a repeat of it too (Stripe retries)', (await webhook(completed(co.orderId, sessionId, 999))) === 200, null);
  claim = await rpc(A, 'railbound_claim_purchases');
  check('the game claims 2,200 coins', claim.delivered.length === 1 && claim.delivered[0].coins === 2200 && claim.profile.coins === before + 2200, { d: claim.delivered, coins: claim.profile.coins, before });
  claim = await rpc(A, 'railbound_claim_purchases');
  check('once only', claim.delivered.length === 0 && claim.profile.coins === before + 2200, claim.delivered);
  const order = await storeApi(S, 'GET', '/v1/payments/orders/' + co.orderId);
  check('the store shows the order delivered', order.body && order.body.status === 'delivered', order);
  check('the profile does not show order ids', !('orders' in claim.profile), Object.keys(claim.profile));

  // another store player cannot take it, a guest-era account cannot buy
  const T = await storeUser('Other Buyer');
  const B = await auth('custom', await ticket(T));
  claim = await rpc(B, 'railbound_claim_purchases');
  check('another player gets none of it', claim.delivered.length === 0, claim.delivered);
  const other = await storeApi(T, 'GET', '/v1/payments/orders/' + co.orderId);
  check('nor sees the order', other.status === 404, other.status);

  // a second pack, then the coins buy an operator skin (3,000)
  const co2 = await rpc(A, 'railbound_coin_checkout', { packId: 'coins_1000' });
  await webhook(completed(co2.orderId, co2.url.split('/').pop(), 499));
  claim = await rpc(A, 'railbound_claim_purchases');
  check('a second purchase adds 1,000', claim.delivered.length === 1 && claim.profile.coins === before + 3200, { d: claim.delivered, coins: claim.profile.coins });
  const buy = await rpc(A, 'railbound_buy_operator', { operatorId: 'op_ranger' });
  check('bought coins buy an operator skin', buy.status === 'ok' && buy.profile.coins === before + 200 && buy.profile.operators.indexOf('op_ranger') >= 0, { status: buy.status, coins: buy.profile && buy.profile.coins });
  const hist = await storeApi(S, 'GET', '/v1/payments/orders');
  check('the launcher order list shows both', hist.body && hist.body.orders && hist.body.orders.length === 2, hist.body);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
