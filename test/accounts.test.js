import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createHandler } from '../api/index.js';
import { LIMITS, accountOf, limited, newCode } from '../server/accounts.js';
import { SAMPLE } from '../server/guest.js';
import { openDb } from '../server/db.js';
import { createLinkedStore } from '../server/store-linked.js';
import { openTurso } from '../server/store-turso.js';
import { fakeTurso } from '../scripts/fake-turso.js';

const OWNER = 'correct horse battery';
const inst = symbol => ({ id: `yahoo:${symbol}`, source: 'yahoo', symbol, label: symbol, name: 'n', type: 'EQUITY', exchange: 'X', currency: 'USD', tz: 'UTC' });
const providers = Object.fromEntries(['yahoo', 'binance'].map(source => [source, {
  QUOTE_TTL: 0, search: async () => [], history: async () => [], quotes: async list => Object.fromEntries(list.map(i => [i.id, { last: 1 }])), describe: async symbol => inst(symbol),
}]));
const line = uid => ({ uid, tool: 'hline', pts: [{ t: 1, p: 2 }] });

async function site(env = {}, turso = fakeTurso()) {
  const handler = createHandler({ APP_PASSWORD: OWNER, OPEN_ACCESS: 'on', TURSO_DATABASE_URL: 'libsql://x', TURSO_AUTH_TOKEN: 't', ...env }, { fetchFn: turso.fetch, providers });
  const server = http.createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  // One browser: keeps the cookie it receives.
  function browser(ip = '10.0.0.1') {
    const b = { cookie: '' };
    b.call = async (method, path, json) => {
      const r = await fetch(`${origin}/api/${path}`, { method, headers: { 'x-real-ip': ip, Cookie: b.cookie, ...(json ? { 'Content-Type': 'application/json' } : {}) }, body: json && JSON.stringify(json) });
      if (r.headers.has('set-cookie')) b.cookie = r.headers.get('set-cookie').split(';')[0];
      return { status: r.status, data: await r.json() };
    };
    b.login = password => b.call('POST', 'login', { password });
    b.ids = async () => (await b.call('GET', 'watchlist')).data.map(i => i.id);
    return b;
  }
  return { browser, turso, origin, close: () => server.close() };
}

test('codes: format, and typing them in any way', () => {
  const code = newCode();
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){2}$/);
  assert.notEqual(code, newCode());
  assert.equal(accountOf(` ${code.toLowerCase().replaceAll('-', ' ')} `), accountOf(code));
  assert.equal(accountOf('O1IL-0000-0000'), accountOf('0111-0000-0000'));
  for (const bad of ['', '1234', 'UUUU-UUUU-UUUU', OWNER, null, 5, 'A'.repeat(1000)]) assert.equal(accountOf(bad), null);
});

test('codes: a person keeps a separate list, on any device, and the owner is untouched', async () => {
  const s = await site();
  try {
    const owner = s.browser(), ana = s.browser(), phone = s.browser(), bob = s.browser();
    await owner.login(OWNER);
    await owner.call('POST', 'watchlist', { id: 'yahoo:AAPL' });
    await owner.call('POST', 'drawings', { id: 'yahoo:AAPL', put: [line('same-uid')] });
    await owner.call('PUT', 'watchlist/flag', { id: 'yahoo:AAPL', flag: 'red' });
    const before = JSON.stringify((await owner.call('GET', 'backup')).data), rev = (await owner.call('GET', 'rev')).data.rev;

    const { code } = (await ana.call('POST', 'code', {})).data;
    await bob.call('POST', 'code', {});
    assert.deepEqual(await ana.ids(), SAMPLE.map(i => i.id));
    assert.equal((await ana.call('GET', 'status')).data.role, 'account');
    assert.equal((await ana.call('POST', 'watchlist', { id: 'yahoo:MINE' })).status, 200);
    await ana.call('DELETE', 'watchlist?id=yahoo:MSFT');
    await ana.call('PUT', 'watchlist/flag', { id: 'yahoo:AAPL', flag: 'blue' });
    await ana.call('PUT', 'watchlist/group', { id: 'yahoo:AAPL', grp: 'Ana' });
    await ana.call('POST', 'drawings', { id: 'yahoo:AAPL', put: [{ ...line('same-uid'), color: '#111111' }] });
    await ana.call('PUT', 'indicators', { a: 1 });
    await ana.call('PUT', 'watchlist/order', { ids: ['yahoo:MINE'] });

    assert.equal((await phone.login(code.toLowerCase())).status, 200);
    const list = (await phone.call('GET', 'watchlist')).data, apple = list.find(i => i.id === 'yahoo:AAPL');
    assert.ok(list.some(i => i.id === 'yahoo:MINE') && !list.some(i => i.id === 'yahoo:MSFT'));
    assert.deepEqual([apple.flag, apple.grp, 'acc' in apple], ['blue', 'Ana', false]);
    assert.equal((await phone.call('GET', 'drawings?id=yahoo:AAPL')).data[0].color, '#111111');
    assert.deepEqual((await phone.call('GET', 'indicators')).data, { a: 1 });
    assert.equal((await phone.call('GET', 'quotes')).data['yahoo:MINE'].last, 1);
    assert.equal((await phone.call('GET', 'candles?id=yahoo:MINE&tf=1d')).status, 200);
    assert.equal((await phone.call('GET', 'selftest')).status, 404);

    assert.deepEqual(await bob.ids(), SAMPLE.map(i => i.id));
    assert.deepEqual((await bob.call('GET', 'drawings?id=yahoo:AAPL')).data, []);
    assert.equal(JSON.stringify((await owner.call('GET', 'backup')).data), before);
    assert.equal((await owner.call('GET', 'rev')).data.rev, rev);
    assert.ok(!JSON.stringify((await ana.call('GET', 'backup')).data).includes('"acc"'));
  } finally { s.close(); }
});

test('codes: bring the list from the browser, or nothing is created', async () => {
  const s = await site();
  try {
    const a = s.browser();
    const backup = { app: 'charts', version: 1, instruments: [inst('ONE')], watchlist: [{ id: 'yahoo:ONE', flag: 'red', grp: '' }], drawings: [{ id: 'yahoo:ONE', data: line('line-one') }], meta: { groups: null, indicators: { x: 1 } } };
    assert.equal((await a.call('POST', 'code', { backup: { hello: 1 } })).status, 400);
    assert.equal(a.cookie, '');
    assert.equal((await openTurso('x', 't', s.turso.fetch).accounts.count()), 0);
    assert.equal((await a.call('POST', 'code', { backup })).status, 200);
    assert.deepEqual((await a.call('GET', 'watchlist')).data.map(i => [i.label, i.flag]), [['ONE', 'red']]);
    assert.equal((await a.call('GET', 'drawings?id=yahoo:ONE')).data.length, 1);
  } finally { s.close(); }
});

test('codes: deleting erases everything of that person only', async () => {
  const s = await site();
  try {
    const a = s.browser(), b = s.browser();
    const { code } = (await a.call('POST', 'code', {})).data;
    await b.call('POST', 'code', {});
    const old = a.cookie;
    assert.equal((await a.call('DELETE', 'code')).status, 200);
    a.cookie = old;
    assert.equal((await a.call('GET', 'watchlist')).status, 401);
    assert.equal((await a.login(code)).status, 403);
    assert.equal((await b.ids()).length, SAMPLE.length);
    const r = await openTurso('x', 't', s.turso.fetch).account(accountOf(code)).usage();
    assert.deepEqual({ ...r }, { symbols: 0, instruments: 0, bytes: 0 });
  } finally { s.close(); }
});

test('codes: wrong ones lock the address, and a right one does not reset the count', async () => {
  const s = await site();
  try {
    const a = s.browser(), code = (await a.call('POST', 'code', {})).data.code, x = s.browser('10.0.0.9');
    for (let i = 0; i < 8; i++) {
      assert.equal((await x.login(i % 2 ? newCode() : 'wrong password!!')).status, 403);
      assert.equal((await s.browser('10.0.0.9').login(code)).status, 200);
    }
    assert.equal((await x.login(OWNER)).status, 429);
    assert.equal((await s.browser('10.0.0.8').login(OWNER)).status, 200);
  } finally { s.close(); }
});

test('codes: only a few per address each day', async () => {
  const s = await site();
  try {
    const made = await Promise.all(Array.from({ length: LIMITS.perDay + 3 }, () => s.browser('10.0.0.7').call('POST', 'code', {})));
    assert.equal(made.filter(r => r.status === 200).length, LIMITS.perDay);
    assert.match(made.find(r => r.status === 429).data.error, /tomorrow/);
    assert.equal((await s.browser('10.0.0.6').call('POST', 'code', {})).status, 200);
  } finally { s.close(); }
});

test('codes: one person cannot store too much', async () => {
  const store = limited(openTurso('x', 't', fakeTurso().fetch).account('a'.repeat(32)), { symbols: 2, instruments: 3, bytes: 200, changes: 5, meta: 10 });
  const file = (symbols, drawings = []) => ({ instruments: [...symbols, 'UNUSED'].map(inst), watchlist: symbols.map(s => ({ id: inst(s).id, flag: '', grp: '' })), drawings });
  await assert.rejects(store.importAll(file(['A', 'B', 'C'])), /no room/);
  await store.importAll(file(['A', 'B']));
  await store.importAll(file(['A', 'B'].slice(0, 1))); // the same symbols again are fine
  assert.equal((await store.exportAll()).instruments.length, 2);
  await assert.rejects(store.addToWatchlist('yahoo:C'), /no room/);
  await assert.rejects(store.setMeta('indicators', 'x'.repeat(11)), /no room/);
  await store.changeDrawings('yahoo:A', [line('drawing1')], []);
  await assert.rejects(store.changeDrawings('yahoo:A', [{ ...line('drawing2'), text: 'x'.repeat(200) }], []), /no room/);
  await store.changeDrawings('yahoo:A', [], ['drawing1']);
});

test('codes: a missing person never falls back to the owner', () => {
  const store = openTurso('x', 't', fakeTurso().fetch);
  for (const acc of [undefined, null, '']) assert.throws(() => store.account(acc));
});

test('open access: without a code, only prices; off unless the owner turns it on', async () => {
  const s = await site();
  try {
    const g = s.browser();
    assert.equal((await g.call('GET', 'ping')).data.open, true);
    assert.equal((await g.call('GET', 'watchlist')).status, 401);
    assert.equal((await g.call('POST', 'open', {})).status, 200);
    assert.equal((await g.call('GET', 'status')).data.role, 'guest');
    assert.deepEqual((await g.call('GET', 'quotes?s=EQUITY:yahoo:ANY')).data, { 'yahoo:ANY': { last: 1 } });
    for (const [m, p, b] of [['GET', 'backup'], ['POST', 'watchlist', { id: 'yahoo:A' }], ['DELETE', 'code'], ['POST', 'backup', {}]]) assert.equal((await g.call(m, p, b)).status, 403, p);

    const a = s.browser();
    const { code } = (await a.call('POST', 'code', {})).data;
    const off = await site({ OPEN_ACCESS: '' }, s.turso);
    try {
      const x = off.browser();
      assert.equal((await x.call('GET', 'ping')).data.open, false);
      for (const [p, b] of [['open', {}], ['code', {}]]) assert.equal((await x.call('POST', p, b)).status, 401);
      assert.equal((await x.login(code)).status, 403);
      for (const cookie of [g.cookie, a.cookie]) { x.cookie = cookie; assert.equal((await x.call('GET', 'watchlist')).status, 401); }
      assert.equal((await x.login(OWNER)).status, 200);
    } finally { off.close(); }
  } finally { s.close(); }
});

test('codes: a session cannot be turned into another one', async () => {
  const s = await site();
  try {
    const a = s.browser(), b = s.browser(), g = s.browser();
    const codeA = (await a.call('POST', 'code', {})).data.code, codeB = (await b.call('POST', 'code', {})).data.code;
    await g.call('POST', 'open', {});
    const x = s.browser(), plain = a.cookie.replace(/=a[0-9a-f]{32}\./, '=');
    for (const cookie of [plain, a.cookie.replace(accountOf(codeA), accountOf(codeB)), g.cookie.replace('=o.', '='), g.cookie.replace('=o.', '=g.'), g.cookie.replace('=o.', `=a${accountOf(codeA)}.`)]) {
      x.cookie = cookie;
      assert.equal((await x.call('GET', 'watchlist')).status, 401, cookie);
    }
  } finally { s.close(); }
});

test('codes: the desktop can share its list with a code', async () => {
  const s = await site();
  try {
    const a = s.browser(), { code } = (await a.call('POST', 'code', {})).data;
    const db = openDb(':memory:'), desktop = createLinkedStore(db);
    db.saveInstrument(inst('DESK'));
    await desktop.addToWatchlist('yahoo:DESK');
    const r = await desktop.connect(s.origin, code);
    assert.equal(r.total.watchlist, SAMPLE.length + 1);
    await desktop.flagWatchlist('yahoo:DESK', 'green');
    assert.equal((await a.call('GET', 'watchlist')).data.find(i => i.id === 'yahoo:DESK').flag, 'green');
    assert.ok(!db.meta('link').includes(code));
  } finally { s.close(); }
});
