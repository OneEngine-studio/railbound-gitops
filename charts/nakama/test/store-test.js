// Integration test of the OneEngine Store integration (ticket sign-in, guest adoption, achievements, play time) against a LOCAL
// Nakama (docker) and a LOCAL OneEngine Platform API. Throwaway accounts only.
// How to run:
//   Platform API (one_engine_store/services/platform-api): PORT=18080 ALLOW_DEV_LOGIN=true PLATFORM_SERVICE_KEY=local-store-service-key
//   Nakama 3.37 (docker), port 17350, socket.server_key testkey, runtime.http_key test-http-key-not-the-default, runtime.env:
//     PLATFORM_API_URL=http://host.docker.internal:18080, PLATFORM_SERVICE_KEY=local-store-service-key,
//     PLAYTIME_FLUSH_S=1, PLAYTIME_FLUSH_MIN_S=1, AGONES_API=http://host.docker.internal:18001 (node mock-agones.js)
//   node store-test.js
// Or against the Platform API docker image in production mode (no dev login): STORE_SIGNUP=1 node store-test.js
const HOST = 'http://localhost:17350', SERVER_KEY = 'testkey', HTTP_KEY = 'test-http-key-not-the-default';
const STORE = 'http://127.0.0.1:18080';
let pass = 0, fail = 0;
const check = (name, ok, extra) => { (ok ? pass++ : fail++); console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  -> ' + JSON.stringify(extra))); };
const tag = Date.now().toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const basic = { Authorization: 'Basic ' + Buffer.from(SERVER_KEY + ':').toString('base64'), 'Content-Type': 'application/json' };

// ---- OneEngine Platform API (what the launcher / the game's store client does)
// STORE_SIGNUP=1: the Platform API runs in production mode (its docker image), where /v1/dev/login does not exist; accounts are
// then made with the real sign-up. It allows 5 sign-ups an hour per client address (behind its proxy), so each test account
// comes from its own documentation address (RFC 5737), as separate players would.
let signups = 0;
async function storeUser(name, own = true) {
  const email = `${name.replace(/\W/g, '').toLowerCase()}-${Math.random().toString(36).slice(2, 7)}-${tag}@example.com`;
  const r = process.env.STORE_SIGNUP === '1'
    ? await fetch(`${STORE}/v1/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `192.0.2.${++signups}` }, body: JSON.stringify({ email, password: 'StoreTest-' + tag + '-Pw!', displayName: name }) })
    : await fetch(`${STORE}/v1/dev/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, displayName: name }) });
  const b = await r.json();
  if (!b.accessToken) throw new Error('store sign-in failed: ' + JSON.stringify(b));
  if (own) await fetch(`${STORE}/v1/library/railbound/claim`, { method: 'POST', headers: { Authorization: 'Bearer ' + b.accessToken } });
  return { name, storeToken: b.accessToken, storeId: b.userId || (b.user && b.user.userId) };
}
async function ticket(su) {
  const r = await fetch(`${STORE}/v1/launch-tickets`, { method: 'POST', headers: { Authorization: 'Bearer ' + su.storeToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ productId: 'railbound', deviceId: 'store-test-device-' + tag }) });
  const b = await r.json();
  return b.ticket;
}
async function storeGet(su, path) {
  const r = await fetch(`${STORE}${path}`, { headers: { Authorization: 'Bearer ' + su.storeToken } });
  return r.json();
}

// ---- Nakama
function session(b) {
  if (!b || !b.token) return { error: b };
  const payload = JSON.parse(Buffer.from(b.token.split('.')[1], 'base64url').toString());
  return { token: b.token, uid: payload.uid, vars: payload.vrs || {}, created: !!b.created };
}
async function authCustom(id) {
  const r = await fetch(`${HOST}/v2/account/authenticate/custom?create=true`, { method: 'POST', headers: basic, body: JSON.stringify({ id }) });
  const b = await r.json();
  return Object.assign(session(b), { httpStatus: r.status, message: b.message });
}
async function authDevice(id, create = true) {
  const r = await fetch(`${HOST}/v2/account/authenticate/device?create=${create}`, { method: 'POST', headers: basic, body: JSON.stringify({ id }) });
  return Object.assign(session(await r.json()), { httpStatus: r.status });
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
async function srv(id, obj) {
  const r = await fetch(`${HOST}/v2/rpc/${id}?http_key=${encodeURIComponent(HTTP_KEY)}&unwrap`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
  return r.json();
}
async function playMatch(user, matchId, placement, kills, survivedSeconds = 600) {
  await rpc(user, 'railbound_allocate', { matchId, players: 1 });
  return srv('railbound_report_match', { matchId, players: [{ userId: user.uid, placement, totalPlayers: 20, kills, survivedSeconds }] });
}

(async () => {
  // ================= ticket sign-in
  const S = await storeUser('Store Pilot');
  let t = await ticket(S);
  check('the store issues a launch ticket', typeof t === 'string' && t.length > 20, t);
  const A = await authCustom(t);
  check('a launch ticket signs in and creates the account', !!A.token && A.created, A);
  check('the session says it is a store account (vars)', A.vars.oe_user === S.storeId && A.vars.ent === '1', A.vars);
  let acc = await api(A, 'GET', '/v2/account');
  check('the account identity is oe:<store user id>', acc.body.custom_id === 'oe:' + S.storeId, acc.body.custom_id);
  check('the store name becomes the display name', acc.body.user.display_name === 'Store Pilot', acc.body.user);
  const firstName = acc.body.user.username;
  check('and the username (letters and digits of it; a suffix when taken)', /^StorePilot(_[0-9a-f]+)?$/.test(firstName), firstName);
  const again = await authCustom(t);
  check('a ticket works once', !again.token && again.httpStatus >= 400, again);
  const A2 = await authCustom(await ticket(S));
  check('a new ticket signs in to the SAME account', A2.uid === A.uid && !A2.created, { a: A.uid, b: A2.uid, created: A2.created });

  const raw = await authCustom('oe:' + S.storeId);
  check('a raw oe: id is refused (nobody can claim a store identity)', !raw.token, raw);
  const junk = await authCustom('x'.repeat(40));
  check('an invalid ticket is refused', !junk.token && /sign in again|invalid/i.test(junk.message || ''), junk.message);
  const N = await storeUser('Not Owner', false);
  const nt = await fetch(`${STORE}/v1/launch-tickets`, { method: 'POST', headers: { Authorization: 'Bearer ' + N.storeToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ productId: 'railbound', deviceId: 'store-test-device-' + tag }) });
  check('the store gives no ticket to a player who does not own the game', nt.status === 403, nt.status);

  // two store players with the same name still get accounts (the second username gets a suffix)
  const S2 = await storeUser('Store Pilot');
  const B = await authCustom(await ticket(S2));
  acc = await api(B, 'GET', '/v2/account');
  check('a second "Store Pilot" gets an account with its own username', !!B.token && acc.body.user.username !== firstName && acc.body.user.username.indexOf('StorePilot') === 0 && acc.body.user.display_name === 'Store Pilot', acc.body.user);

  // ---- linking
  const D = await authDevice(`store-test-guest-link-${tag}-xxxxxxxx`);
  let link = await api(D, 'POST', '/v2/account/link/custom', { id: 'oe:' + S.storeId });
  check('linking a raw oe: id is refused', link.status >= 400, link);
  acc = await api(A, 'GET', '/v2/account');
  check('the store account still has its identity', acc.body.custom_id === 'oe:' + S.storeId, acc.body.custom_id);
  const S3 = await storeUser('Linker');
  link = await api(D, 'POST', '/v2/account/link/custom', { id: await ticket(S3) });
  acc = await api(D, 'GET', '/v2/account');
  check('linking with a ticket adds the store identity to a guest', link.status === 200 && acc.body.custom_id === 'oe:' + S3.storeId, { link, id: acc.body.custom_id });
  const viaStore = await authCustom(await ticket(S3));
  check('and the store sign-in then opens that guest account', viaStore.uid === D.uid, { d: D.uid, s: viaStore.uid });

  // ================= guest adoption: a new store account takes over this PC's guest progress
  const guestDevice = `store-test-guest-${tag}-xxxxxxxx`;
  const G = await authDevice(guestDevice);
  await playMatch(G, 'store-' + tag + '-g1', 3, 2);
  const S4 = await storeUser('Adopter');
  const C = await authCustom(await ticket(S4));
  let r = await rpc(C, 'railbound_adopt_guest', { deviceId: guestDevice, dryRun: true });
  check('dry run shows the guest progress', r.status === 'ok' && r.guest && r.guest.matches === 1 && r.guest.kills === 2, r);
  r = await rpc(G, 'railbound_adopt_guest', { deviceId: guestDevice });
  check('a guest cannot adopt (only a store account can)', r.status === 'not_store_account', r.status);
  r = await rpc(C, 'railbound_adopt_guest', { deviceId: 'no-such-device-' + tag });
  check('an unknown device is refused', r.status === 'no_guest', r.status);
  r = await rpc(C, 'railbound_adopt_guest', { deviceId: guestDevice });
  check('the store account takes over the guest', r.status === 'moved' && r.userId === G.uid, r);
  const C2 = await authCustom(await ticket(S4));
  check('the store sign-in now opens the guest account', C2.uid === G.uid, { g: G.uid, c: C2.uid });
  const prof = await rpc(C2, 'railbound_profile');
  check('with its progress', prof.profile && prof.profile.matches === 1 && prof.profile.kills === 2, prof.profile && prof.profile.matches);
  acc = await api(C2, 'GET', '/v2/account');
  check('the device sign-in of that PC still works (same account)', (await authDevice(guestDevice, false)).uid === G.uid, null);
  check('the account carries the store name', acc.body.user.display_name === 'Adopter', acc.body.user.display_name);
  const gone = await api(C, 'GET', '/v2/account');
  check('the empty store account is gone', gone.status >= 400, gone.status);
  r = await rpc(B, 'railbound_adopt_guest', { deviceId: guestDevice });
  check('a guest that already has a store identity cannot be taken again', r.status === 'guest_already_linked', r.status);
  await playMatch(B, 'store-' + tag + '-b1', 5, 1);
  const G2dev = `store-test-guest2-${tag}-xxxxxxxx`;
  const G2 = await authDevice(G2dev);
  await playMatch(G2, 'store-' + tag + '-g2', 4, 1);
  r = await rpc(B, 'railbound_adopt_guest', { deviceId: G2dev });
  check('a store account with its own progress cannot adopt (nothing is merged or lost)', r.status === 'store_account_has_progress', r.status);

  // ================= achievements
  const P = await authDevice(`store-test-ach-${tag}-xxxxxxxx`);
  r = await rpc(P, 'railbound_achievements');
  check('19 achievements, none unlocked', r.status === 'ok' && r.total === 19 && r.unlocked === 0, { total: r.total, unlocked: r.unlocked });
  const ghost = r.achievements.find((a) => a.id === 'ghost_train');
  check('a hidden achievement does not show its name', ghost.name === 'Hidden' && ghost.description.indexOf('elimination') < 0, ghost);
  const before = (await rpc(P, 'railbound_profile')).profile.coins;
  await playMatch(P, 'store-' + tag + '-p1', 1, 5, 950);
  r = await rpc(P, 'railbound_achievements');
  const ids = r.achievements.filter((a) => a.unlocked).map((a) => a.id).sort();
  check('a win with 5 kills and 15+ minutes unlocks 5 achievements', JSON.stringify(ids) === JSON.stringify(['first_blood', 'first_match', 'first_win', 'kills_match_5', 'survive_15']), ids);
  const after = (await rpc(P, 'railbound_profile')).profile;
  const matchCoins = after.lastAward.coins + after.lastAward.levelBonusCoins;
  check('they pay their coins once (100+100+500+300+200)', after.coins - before - matchCoins === 1200, { before, after: after.coins, matchCoins });
  const notes = await api(P, 'GET', '/v2/notification?limit=100');
  const achNotes = (notes.body.notifications || []).filter((n) => n.code === 104);
  check('one achievement notification (104) each', achNotes.length === 5, achNotes.map((n) => n.subject));
  r = await rpc(P, 'railbound_achievements');
  check('asking again unlocks nothing new', r.newlyUnlocked.length === 0 && r.unlocked === 5, r.newlyUnlocked);
  const progress = r.achievements.find((a) => a.id === 'matches_25');
  check('progress is shown (1 / 25 matches)', progress.progress === 1 && progress.goal === 25 && !progress.unlocked, progress);
  await playMatch(P, 'store-' + tag + '-p2', 1, 0, 300);
  r = await rpc(P, 'railbound_achievements');
  const g2 = r.achievements.find((a) => a.id === 'ghost_train');
  check('a win without a kill unlocks the hidden one, and it shows its name', g2.unlocked && g2.name === 'Ghost Train', g2);
  const w = await api(P, 'PUT', '/v2/storage', { objects: [{ collection: 'player_economy', key: 'profile', value: JSON.stringify({ achievements: { wins_10: 1 } }), permission_read: 1, permission_write: 1 }] });
  check('a client cannot write achievements', w.status >= 400, w.status);
  const ps = await api(P, 'PUT', '/v2/storage', { objects: [{ collection: 'player_stats', key: 'playtime', value: JSON.stringify({ total: 999999 }), permission_read: 1, permission_write: 1 }] });
  check('a client cannot write play time', ps.status >= 400, ps.status);
  const fresh = await authDevice(`store-test-fresh-${tag}-xxxxxxxx`);
  const pre = await api(fresh, 'PUT', '/v2/storage', { objects: [{ collection: 'player_economy', key: 'profile', value: JSON.stringify({ coins: 999999, level: 99 }), permission_read: 1, permission_write: 0 }] });
  check('a brand-new account cannot create its own profile first', pre.status >= 400 && (await rpc(fresh, 'railbound_profile')).profile.coins === 0, pre.status);
  const join = await api(fresh, 'PUT', '/v2/storage', { objects: [{ collection: 'railbound_join', key: 'a'.repeat(64), value: JSON.stringify({ token: 'x' }), permission_read: 0, permission_write: 0 }] });
  check('nor a match join record', join.status >= 400, join.status);
  const own = await api(fresh, 'PUT', '/v2/storage', { objects: [{ collection: 'player_data', key: 'settings', value: JSON.stringify({ volume: 1 }), permission_read: 1, permission_write: 1 }] });
  check('the client still saves its own data (settings)', own.status === 200, own);

  // operators_3: bought with server coins
  await srv('railbound_send_gift', { giftId: 'store-test-' + tag, coins: 10000, subject: 'test', message: 'test', userIds: [P.uid], expiresInHours: 1 });
  await rpc(P, 'railbound_claim_gift', { giftId: 'store-test-' + tag });
  await rpc(P, 'railbound_buy_operator', { operatorId: 'op_ranger' });
  await rpc(P, 'railbound_buy_operator', { operatorId: 'op_vector' });
  const buy3 = await rpc(P, 'railbound_buy_operator', { operatorId: 'op_vector_arctic' });
  check('the new operators are on sale at the server prices', buy3.status === 'ok' && buy3.prices.op_ranger === 3000 && buy3.prices.op_vector_shadow === 4000, { status: buy3.status, prices: buy3.prices });
  check('buying a third operator unlocks Collector', buy3.newlyUnlocked && buy3.newlyUnlocked.length === 1 && buy3.newlyUnlocked[0].id === 'operators_3', buy3.newlyUnlocked);
  const swat = await rpc(P, 'railbound_buy_operator', { operatorId: 'op_swat' });
  check('the dropped S.W.A.T. operator is no longer sold', swat.status !== 'ok' && !('op_swat' in (buy3.prices || {})), swat);

  // ---- a store account's unlocks reach the store
  await playMatch(A, 'store-' + tag + '-a1', 2, 1, 120);
  const mine = await storeGet(S, '/v1/me/achievements?productId=railbound');
  const storeIds = (mine.items || []).filter((i) => i.unlocked).map((i) => i.id).sort();
  check('the store shows the store account\'s unlocks', JSON.stringify(storeIds) === JSON.stringify(['first_blood', 'first_match']), storeIds);
  check('the store knows all 19 definitions', mine.total === 19, mine.total);
  const guestStore = await storeGet(S4, '/v1/me/achievements?productId=railbound');
  check('the adopted guest\'s earlier unlocks reach the store too', (guestStore.items || []).filter((i) => i.unlocked).length === 2, guestStore.items && guestStore.items.filter((i) => i.unlocked).map((i) => i.id));

  // ================= play time
  r = await rpc(A, 'railbound_playtime');
  check('the first beat starts a session and adds nothing', r.status === 'ok' && r.added === 0, r);
  await sleep(3200);
  r = await rpc(A, 'railbound_playtime');
  check('the next beat adds the real time in between (3 s)', r.added >= 3 && r.added <= 4 && r.totalSeconds >= 3, r);
  await sleep(1200);
  r = await rpc(A, 'railbound_playtime');
  const pt = await storeGet(S, '/v1/me/playtime');
  const item = (pt.items || []).find((i) => i.productId === 'railbound');
  check('play time is forwarded to the store', item && item.totalSeconds >= 4 && item.totalSeconds <= r.totalSeconds, { store: item, nakama: r.totalSeconds });
  const g = await authDevice(`store-test-pt-${tag}-xxxxxxxx`);
  await rpc(g, 'railbound_playtime'); await sleep(1100);
  r = await rpc(g, 'railbound_playtime');
  check('a guest\'s play time is counted too (not forwarded: no store account)', r.status === 'ok' && r.added >= 1, r);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
