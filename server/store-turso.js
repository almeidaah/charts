// Cloud database (Turso) over plain HTTP, no dependencies.
// Stores only user data; price history always comes from the providers.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS instruments (id TEXT PRIMARY KEY, source TEXT NOT NULL, symbol TEXT NOT NULL, label TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '', type TEXT NOT NULL DEFAULT '', exchange TEXT NOT NULL DEFAULT '',
    currency TEXT NOT NULL DEFAULT '', tz TEXT NOT NULL DEFAULT 'UTC')`,
  `CREATE TABLE IF NOT EXISTS watchlist (id TEXT PRIMARY KEY, pos INTEGER NOT NULL, flag TEXT NOT NULL DEFAULT '', grp TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS drawings (uid TEXT PRIMARY KEY, id TEXT NOT NULL, data TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS drawings_by_id ON drawings (id)`,
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  // People with a code. "acc" comes from the code, which is not stored. The owner's tables are the ones above.
  `CREATE TABLE IF NOT EXISTS accounts (acc TEXT PRIMARY KEY, origin TEXT NOT NULL, created INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS acc_instruments (acc TEXT NOT NULL, id TEXT NOT NULL, source TEXT NOT NULL, symbol TEXT NOT NULL, label TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '', type TEXT NOT NULL DEFAULT '', exchange TEXT NOT NULL DEFAULT '',
    currency TEXT NOT NULL DEFAULT '', tz TEXT NOT NULL DEFAULT 'UTC', PRIMARY KEY (acc, id))`,
  `CREATE TABLE IF NOT EXISTS acc_watchlist (acc TEXT NOT NULL, id TEXT NOT NULL, pos INTEGER NOT NULL, flag TEXT NOT NULL DEFAULT '', grp TEXT NOT NULL DEFAULT '', PRIMARY KEY (acc, id))`,
  `CREATE TABLE IF NOT EXISTS acc_drawings (acc TEXT NOT NULL, uid TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (acc, uid))`,
  `CREATE TABLE IF NOT EXISTS acc_meta (acc TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (acc, key))`,
];
const ACCOUNT_TABLES = ['accounts', 'acc_instruments', 'acc_watchlist', 'acc_drawings', 'acc_meta'];
const INST = ['id', 'source', 'symbol', 'label', 'name', 'type', 'exchange', 'currency', 'tz'];
const instArgs = i => [i.id, i.source, i.symbol, i.label, i.name ?? '', i.type ?? '', i.exchange ?? '', i.currency ?? '', i.tz ?? 'UTC'];

const encode = v => (v == null ? { type: 'null' }
  : Number.isInteger(v) ? { type: 'integer', value: String(v) }
  : typeof v === 'number' ? { type: 'float', value: v }
  : { type: 'text', value: String(v) });
const decode = c => (c.type === 'null' ? null : c.type === 'integer' || c.type === 'float' ? Number(c.value) : c.value);
const toStmt = ([sql, ...args]) => ({ sql, args: args.map(encode), want_rows: true });

export function openTurso(url, token, fetchFn = fetch) {
  const endpoint = url.replace(/^libsql:/, 'https:').replace(/\/+$/, '') + '/v2/pipeline';

  async function pipeline(request) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetchFn(endpoint, {
          method: 'POST', signal: AbortSignal.timeout(15000),
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requests: [request, { type: 'close' }] }),
        });
      } catch (e) {
        if (attempt < 1) continue;
        throw new Error('Database: no response');
      }
      if (!res.ok) {
        if (res.status >= 500 && attempt < 1) continue;
        throw new Error(res.status === 401 || res.status === 403 ? 'Database: access denied (check TURSO_AUTH_TOKEN)' : `Database: HTTP ${res.status}`);
      }
      const { results: [r] } = await res.json();
      if (r.type !== 'ok') throw new Error(`Database: ${r.error?.message ?? 'error'}`);
      return r.response.result;
    }
  }
  const rowsOf = r => r.rows.map(row => Object.fromEntries(r.cols.map((c, i) => [c.name, decode(row[i])])));

  // Several statements in one transaction: all or nothing.
  async function batch(list) {
    if (!list.length) return;
    const steps = [{ stmt: { sql: 'BEGIN IMMEDIATE' } }];
    for (const s of list) steps.push({ stmt: toStmt(s), condition: { type: 'ok', step: steps.length - 1 } });
    steps.push({ stmt: { sql: 'COMMIT' }, condition: { type: 'ok', step: steps.length - 1 } });
    steps.push({ stmt: { sql: 'ROLLBACK' }, condition: { type: 'not', cond: { type: 'ok', step: steps.length - 1 } } });
    const r = await pipeline({ type: 'batch', batch: { steps } });
    const err = r.step_errors.slice(0, -1).find(Boolean);
    if (err) throw new Error(`Database: ${err.message}`);
  }

  let ready = null;
  function init() {
    ready ??= batch(SCHEMA.map(sql => [sql])).catch(e => { ready = null; throw e; });
    return ready;
  }
  async function all(sql, ...args) { await init(); return rowsOf(await pipeline({ type: 'execute', stmt: toStmt([sql, ...args]) })); }
  async function tx(list) { await init(); return batch(list); }
  const one = async (...a) => (await all(...a))[0];

  // acc = null is the owner. Anyone else uses the acc_ tables, and every statement carries their "acc".
  function storeFor(acc) {
    const own = acc == null, t = own ? '' : 'acc_', col = own ? '' : 'acc, ', mark = own ? '' : '?, ', mine = own ? '' : 'acc = ? AND ', who = own ? [] : [acc];
    const everything = own ? '' : 'WHERE acc = ?';
    const putInst = i => [`INSERT INTO ${t}instruments (${col}${INST.join(', ')}) VALUES (${mark}${INST.map(() => '?').join(', ')})
      ON CONFLICT(${col}id) DO UPDATE SET label=excluded.label, name=excluded.name, type=excluded.type,
        exchange=excluded.exchange, currency=excluded.currency, tz=excluded.tz`, ...who, ...instArgs(i)];
    const addWatch = id => [`INSERT OR IGNORE INTO ${t}watchlist (${col}id, pos) VALUES (${mark}?, (SELECT COALESCE(MAX(pos), -1) + 1 FROM ${t}watchlist ${everything}))`, ...who, id, ...who];
    const putDraw = (id, d) => [`INSERT INTO ${t}drawings (${col}uid, id, data) VALUES (${mark}?, ?, ?) ON CONFLICT(${col}uid) DO UPDATE SET data = excluded.data WHERE id = excluded.id`, ...who, d.uid, id, JSON.stringify(d)];
    const putMeta = (key, value) => [`INSERT OR REPLACE INTO ${t}meta (${col}key, value) VALUES (${mark}?, ?)`, ...who, key, value];
    const bump = [`INSERT INTO ${t}meta (${col}key, value) VALUES (${mark}'rev', '1') ON CONFLICT(${col}key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`, ...who];
    const change = list => tx([...list, bump]); // user data: also moves the revision
    const meta = async key => (await one(`SELECT value FROM ${t}meta WHERE ${mine}key = ?`, ...who, key))?.value ?? null;

    return {
      instrument: id => one(`SELECT ${INST.join(', ')} FROM ${t}instruments WHERE ${mine}id = ?`, ...who, id),
      saveInstrument: i => change([putInst(i)]),
      watchlist: () => all(`SELECT ${INST.map(c => 'i.' + c).join(', ')}, w.flag, w.grp FROM ${t}watchlist w JOIN ${t}instruments i USING (${col}id) ${own ? '' : 'WHERE w.acc = ?'} ORDER BY w.pos`, ...who),
      addToWatchlist: id => change([addWatch(id)]),
      removeFromWatchlist: id => change([[`DELETE FROM ${t}watchlist WHERE ${mine}id = ?`, ...who, id]]),
      flagWatchlist: (id, flag) => change([[`UPDATE ${t}watchlist SET flag = ? WHERE ${mine}id = ?`, flag, ...who, id]]),
      groupWatchlist: (id, grp) => change([[`UPDATE ${t}watchlist SET grp = ? WHERE ${mine}id = ?`, grp, ...who, id]]),
      reorderWatchlist: ids => change(ids.map((id, i) => [`UPDATE ${t}watchlist SET pos = ? WHERE ${mine}id = ?`, i, ...who, id])),
      drawings: async id => (await all(`SELECT data FROM ${t}drawings WHERE ${mine}id = ? ORDER BY rowid`, ...who, id)).map(r => JSON.parse(r.data)),
      changeDrawings: (id, put, del) => change([
        ...put.map(d => putDraw(id, d)),
        ...del.map(uid => [`DELETE FROM ${t}drawings WHERE ${mine}id = ? AND uid = ?`, ...who, id, uid]),
      ]),
      meta,
      setMeta: (key, value) => (key.startsWith('login:') ? tx : change)([putMeta(key, value)]),
      rev: async () => Number(await meta('rev') ?? 0),
      deleteMeta: key => tx([[`DELETE FROM ${t}meta WHERE ${mine}key = ?`, ...who, key]]),
      exportAll: async () => ({
        instruments: await all(`SELECT ${INST.join(', ')} FROM ${t}instruments ${everything}`, ...who),
        watchlist: await all(`SELECT id, flag, grp FROM ${t}watchlist ${everything} ORDER BY pos`, ...who),
        drawings: (await all(`SELECT id, data FROM ${t}drawings ${everything} ORDER BY rowid`, ...who)).map(r => ({ id: r.id, data: JSON.parse(r.data) })),
      }),
      importAll: b => change([
        ...b.instruments.map(putInst),
        ...b.watchlist.flatMap(w => [addWatch(w.id), [`UPDATE ${t}watchlist SET flag = ?, grp = ? WHERE ${mine}id = ?`, w.flag, w.grp, ...who, w.id]]),
        ...b.drawings.map(d => putDraw(d.id, d.data)),
      ]),
      // How much is stored, to keep each person within the limits.
      usage: () => one(`SELECT (SELECT COUNT(*) FROM ${t}watchlist ${everything}) AS symbols, (SELECT COUNT(*) FROM ${t}instruments ${everything}) AS instruments,
        (SELECT COALESCE(SUM(LENGTH(data)), 0) FROM ${t}drawings ${everything}) AS bytes`, ...who, ...who, ...who),
    };
  }

  return {
    ...storeFor(null),
    account: acc => { if (!acc) throw new Error('Missing account'); return storeFor(acc); },
    accounts: {
      exists: async acc => !!(await one('SELECT 1 AS yes FROM accounts WHERE acc = ?', acc)),
      count: async () => (await one('SELECT COUNT(*) AS n FROM accounts')).n,
      // One statement, so parallel requests cannot go over the limits. Returns false when a limit was reached.
      create: async ({ acc, origin, now, perDay, max }) => (await all(`INSERT INTO accounts (acc, origin, created) SELECT ?, ?, ?
        WHERE (SELECT COUNT(*) FROM accounts) < ? AND (SELECT COUNT(*) FROM accounts WHERE origin = ? AND created > ?) < ? RETURNING acc`,
      acc, origin, now, max, origin, now - 86400_000, perDay)).length > 0,
      remove: acc => tx(ACCOUNT_TABLES.map(name => [`DELETE FROM ${name} WHERE acc = ?`, acc])),
    },
  };
}
