// Single Vercel function: handles everything under /api/*.
import { createHmac } from 'node:crypto';
import pkg from '../package.json' with { type: 'json' };
import { createAuth, guestProblem } from '../server/auth.js';
import { accountOf, limited, newCode, LIMITS } from '../server/accounts.js';
import { createGuestStore, createLimiter, guestList, guestMay, sampleBackup } from '../server/guest.js';
import { createMarket } from '../server/market.js';
import { createRemoteMarket } from '../server/remote-market.js';
import { createIcons, memoryCache } from '../server/icons.js';
import { createRoutes, HttpError, readJson, sendResult } from '../server/routes.js';
import { openTurso } from '../server/store-turso.js';

const SEEN_MS = 60_000, MAX_BODY = 2_000_000;
const addressOf = req => req.headers['x-real-ip'] ?? (req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();

export function createHandler(env, { fetchFn, providers, iconFetch } = {}) {
  // Lets anyone use the site, with a code of their own or without one. Off unless the owner turns it on.
  const open = /^(on|true|1|yes)$/i.test((env.OPEN_ACCESS ?? '').trim());
  let app = null;
  function boot() {
    if (app) return app;
    // The Vercel integration may add a prefix to the names, such as STORAGE_TURSO_DATABASE_URL.
    const setting = name => {
      const key = env[name] ? name : Object.keys(env).find(k => k.endsWith(`_${name}`) && env[k]);
      if (!key) throw new HttpError(503, `Setup is incomplete: ${name} is missing in the Vercel project settings`);
      return env[key].trim();
    };
    const url = setting('TURSO_DATABASE_URL'), token = setting('TURSO_AUTH_TOKEN'), password = setting('APP_PASSWORD');
    const guestPassword = (env.GUEST_PASSWORD ?? '').trim(); // optional
    const ownerStore = openTurso(url, token, fetchFn);
    let auth;
    try { auth = createAuth({ password, guestPassword, open, secret: token, store: ownerStore }); }
    catch (e) { throw new HttpError(503, `Setup is incomplete: ${e.message}`); }
    // People with a code can import symbol details, so their logos are kept apart from everyone else's.
    const icons = createIcons(memoryCache(), iconFetch), accountIcons = createIcons(memoryCache(), iconFetch);
    const attempt = async fn => { const t = Date.now(); try { await fn(); return { ok: true, ms: Date.now() - t }; } catch (e) { return { ok: false, error: e.message }; } };
    const guest = guestPassword ? guestProblem(password, guestPassword) ?? 'on' : 'off';

    // Everyone uses the same code over a different store; see server/guest.js and server/accounts.js.
    function routesFor(role, store) {
      const market = createRemoteMarket(store, providers);
      // Guests have different lists, so they never share the answer kept for one list.
      const quotes = role === 'guest' ? list => createMarket(store, providers).quotes(list) : market.quotes;
      const extra = {
        'GET /api/status': () => ({ version: pkg.version, cloud: true, role, open, ...(role === 'owner' ? { guest } : {}), sync: { running: false, seeding: false, done: 0, total: 0, errors: [] }, coverage: [] }),
        'GET /api/quotes': async ({ query }) => {
          const list = role === 'guest' ? guestList(query.getAll('s')) : await store.watchlist();
          let focus = list.find(i => i.id === query.get('focus'));
          if (focus && role === 'guest') focus = await store.instrument(focus.id).catch(() => null);
          const [data, stats] = await Promise.all([quotes(list), focus ? market.stats(focus).catch(() => ({})) : {}]);
          if (focus) data[focus.id] = { ...data[focus.id], ...stats };
          return data;
        },
        ...(role === 'guest' ? { 'GET /api/instrument': async ({ query }) => {
          const inst = await store.instrument(query.get('id') ?? '');
          if (!inst) throw new HttpError(400, 'Invalid symbol');
          return inst;
        } } : {}),
        ...(role === 'owner' ? { 'GET /api/selftest': async () => ({
          database: await attempt(() => store.meta('groups')),
          yahoo: await attempt(() => market.candles({ id: 'yahoo:AAPL', source: 'yahoo', symbol: 'AAPL', type: 'EQUITY', tz: 'America/New_York' }, '1d')),
          binance: await attempt(() => market.candles({ id: 'binance:BTCUSDT', source: 'binance', symbol: 'BTCUSDT', type: 'CRYPTOCURRENCY', tz: 'UTC' }, '1d', { since: Math.floor(Date.now() / 1000) - 86400 })),
        }) } : {}),
      };
      return createRoutes({ store, market, icons: role === 'account' ? accountIcons : icons, extra });
    }
    const { providers: sources } = createMarket(null, providers);
    const byRole = { owner: routesFor('owner', ownerStore), guest: routesFor('guest', createGuestStore((source, symbol) => sources[source].describe(symbol))) };

    // Recently seen people, so most requests skip the check that the code still exists.
    const people = new Map();
    async function account(acc) {
      const hit = people.get(acc);
      if (hit && Date.now() - hit.at < SEEN_MS) return hit.routes;
      if (!await ownerStore.accounts.exists(acc)) { people.delete(acc); return null; }
      if (people.size >= 200) people.clear();
      const routes = hit?.routes ?? routesFor('account', limited(ownerStore.account(acc)));
      people.set(acc, { at: Date.now(), routes });
      return routes;
    }
    // Makes a new code, with the list the person already has in the browser or the sample one.
    async function createCode(backup, address) {
      const code = newCode(), acc = accountOf(code);
      const origin = createHmac('sha256', token).update('code|' + address).digest('hex').slice(0, 24);
      if (!await ownerStore.accounts.create({ acc, origin, now: Date.now(), perDay: LIMITS.perDay, max: LIMITS.accounts })) {
        throw new HttpError(429, await ownerStore.accounts.count() >= LIMITS.accounts ? 'This site is not taking new codes right now.' : 'Too many codes were created from here. Try again tomorrow.');
      }
      try { await (await account(acc)).run('POST', '/api/backup', { body: async () => backup }); }
      catch (e) { await removeCode(acc); throw e; }
      return { code, cookie: auth.accountSession(acc) };
    }
    async function removeCode(acc) { people.delete(acc); await ownerStore.accounts.remove(acc); }
    const signIn = async text => { const acc = open && accountOf(text); return acc && await ownerStore.accounts.exists(acc) ? auth.accountSession(acc) : null; };
    return (app = { auth, routes: byRole, account, createCode, removeCode, signIn });
  }

  const limit = createLimiter(); // signing in, and everything done by anyone but the owner

  return async function handler(req, res) {
    const send = (status, data, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
      res.end(JSON.stringify(data));
    };
    try {
      const url = new URL(req.url, 'https://x');
      const rewritten = url.searchParams.get('__path'); // the Vercel rewrite may pass the path here
      url.searchParams.delete('__path');
      const path = rewritten != null ? '/api/' + rewritten.replace(/^\/+/, '') : url.pathname.replace(/\/+$/, '');
      const host = req.headers['x-forwarded-host'] ?? req.headers.host;
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== host) throw new HttpError(403, 'Origin not allowed');

      if (req.method === 'GET' && path === '/api/ping') return send(200, { app: 'charts-app', cloud: true, open });
      const { auth, routes: byRole, account, createCode, removeCode, signIn } = boot();
      if (req.method === 'POST' && path === '/api/login') {
        const { password } = await readJson(req, 10_000);
        const ip = addressOf(req);
        limit(ip);
        // A right code never touches the count of wrong attempts, so it cannot be used to guess the owner password.
        const person = await signIn(password);
        if (person) return send(200, { ok: true }, { 'Set-Cookie': person });
        const r = await auth.login(password, ip);
        if (r.locked) throw new HttpError(429, 'Too many attempts. Try again in 15 minutes.');
        if (!r.cookie) throw new HttpError(403, open ? 'Wrong code or password' : 'Wrong password');
        return send(200, { ok: true }, { 'Set-Cookie': r.cookie });
      }
      if (open && req.method === 'POST' && path === '/api/open') {
        await readJson(req, 1000);
        return send(200, { ok: true }, { 'Set-Cookie': auth.openSession() });
      }
      if (open && req.method === 'POST' && path === '/api/code') {
        limit(addressOf(req));
        const { backup } = await readJson(req, MAX_BODY);
        const { code, cookie } = await createCode(backup ?? sampleBackup(), addressOf(req));
        return send(200, { code }, { 'Set-Cookie': cookie });
      }
      const { role, acc } = auth.check(req.headers.cookie) ?? {};
      if (req.method === 'POST' && path === '/api/logout' && role) return send(200, { ok: true }, { 'Set-Cookie': auth.logout() });
      const routes = role === 'account' ? await account(acc) : byRole[role];
      if (!routes) throw new HttpError(401, 'Sign in required');
      if (role !== 'owner') limit(addressOf(req));
      if (role === 'guest' && !guestMay(req.method, path)) throw new HttpError(403, 'Guests cannot do this');
      if (role === 'account' && req.method === 'DELETE' && path === '/api/code') {
        await removeCode(acc);
        return send(200, { ok: true }, { 'Set-Cookie': auth.logout() });
      }
      if (!routes.has(req.method, path)) throw new HttpError(404, 'Not found');
      sendResult(res, await routes.run(req.method, path, { query: url.searchParams, body: () => readJson(req, role === 'owner' ? undefined : MAX_BODY) }));
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 502;
      if (status >= 500) console.error(req.method, req.url?.split('?')[0], e.message);
      send(status, { error: e.message });
    }
  };
}

export default createHandler(process.env);
