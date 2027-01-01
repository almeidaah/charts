// What a guest adds, draws and chooses is kept in this browser only. The server just answers with prices.
const KEY = 'guest';
const MAX_SYMBOLS = 100;
const INST = ['id', 'source', 'symbol', 'label', 'name', 'type', 'exchange', 'currency', 'tz'];
// list = null: nothing changed yet, so the sample list of the site is shown.
const empty = () => ({ list: null, drawings: {}, flags: {}, grps: {}, order: [], groups: {}, indicators: null });
const instOf = i => Object.fromEntries(INST.map(k => [k, i[k] ?? '']));

// The storage is looked up when needed: some browsers refuse access to it.
// "describe" gets the details of a symbol from the server.
export function createGuestLocal(storage = () => globalThis.localStorage, describe) {
  let sample = null; // the list of the site, once it is known
  function read() {
    try { return { ...empty(), ...JSON.parse(storage().getItem(KEY) ?? '{}') }; } catch { return empty(); }
  }
  function change(fn) {
    const d = read();
    d.list ??= sample;
    fn(d);
    try { storage().setItem(KEY, JSON.stringify(d)); } catch { throw new Error('This browser could not save it.'); }
    return { ok: true };
  }
  function arranged(d, list) {
    const at = id => { const i = d.order.indexOf(id); return i < 0 ? d.order.length : i; };
    return list.map(i => ({ ...i, flag: d.flags[i.id] ?? i.flag ?? '', grp: d.grps[i.id] ?? i.grp ?? '' })).sort((a, b) => at(a.id) - at(b.id));
  }
  function putDrawings(d, id, put, del = []) {
    const items = (d.drawings[id] ?? []).filter(x => !del.includes(x.uid));
    for (const x of put) { const i = items.findIndex(y => y.uid === x.uid); if (i >= 0) items[i] = x; else items.push(x); }
    d.drawings[id] = items;
  }
  function addTo(d, inst) {
    if (d.list.some(i => i.id === inst.id)) return;
    if (d.list.length >= MAX_SYMBOLS) throw new Error(`There is no room for more symbols here (up to ${MAX_SYMBOLS}).`);
    d.list.push(instOf(inst));
    d.order = [...d.order.filter(x => x !== inst.id), ...(d.order.length ? [inst.id] : [])]; // new symbols go last
  }
  // The same file the server makes, so it can be imported anywhere.
  function backup() {
    const d = read(), list = arranged(d, d.list ?? sample ?? []), ids = new Set(list.map(i => i.id));
    return {
      app: 'charts', version: 1, instruments: list.map(instOf), watchlist: list.map(({ id, flag, grp }) => ({ id, flag, grp })),
      drawings: Object.entries(d.drawings).filter(([id]) => ids.has(id)).flatMap(([id, items]) => items.map(data => ({ id, data }))),
      meta: { groups: d.groups.order ? d.groups : null, indicators: d.indicators },
    };
  }
  function restore(b) {
    const insts = new Map((Array.isArray(b?.instruments) ? b.instruments : []).map(i => [i?.id, i]));
    const fine = b?.app === 'charts' && Array.isArray(b.watchlist) && Array.isArray(b.drawings)
      && b.watchlist.every(w => insts.has(w?.id)) && [...insts].every(([id, i]) => /^(yahoo|binance):\S{1,40}$/.test(id) && INST.every(k => typeof i[k] === 'string'))
      && b.drawings.every(x => insts.has(x?.id) && typeof x.data?.uid === 'string' && typeof x.data.tool === 'string' && Array.isArray(x.data.pts) && x.data.pts.length && x.data.pts.every(p => Number.isFinite(p?.t) && Number.isFinite(p?.p)));
    if (!fine) throw new Error('This file is not a Charts backup');
    change(d => {
      d.list ??= [];
      for (const w of b.watchlist) { addTo(d, insts.get(w.id)); d.flags[w.id] = String(w.flag ?? ''); d.grps[w.id] = String(w.grp ?? ''); }
      for (const x of b.drawings) putDrawings(d, x.id, [x.data]);
      if (Array.isArray(b.meta?.groups?.order)) d.groups = b.meta.groups;
      if (b.meta?.indicators) d.indicators = b.meta.indicators;
    });
    return { watchlist: b.watchlist.length, drawings: b.drawings.length };
  }
  const routes = {
    'GET watchlist': () => { const d = read(); return d.list ? arranged(d, d.list) : undefined; },
    'POST watchlist': async (q, { id }) => { const inst = await describe(id); change(d => { d.list ??= []; addTo(d, inst); }); return inst; },
    'DELETE watchlist': q => change(d => { d.list = (d.list ?? []).filter(i => i.id !== q.get('id')); }),
    'GET drawings': q => read().drawings[q.get('id')] ?? [],
    'POST drawings': (q, { id, put = [], del = [] }) => change(d => putDrawings(d, id, put, del)),
    'GET indicators': () => read().indicators,
    'PUT indicators': (q, cfg) => change(d => { d.indicators = cfg; }),
    'GET groups': () => read().groups,
    'PUT groups': (q, g) => change(d => { d.groups = { on: g.on, order: g.order, closed: g.closed }; }),
    'PUT watchlist/flag': (q, { id, flag }) => change(d => { d.flags[id] = flag; }),
    'PUT watchlist/group': (q, { id, grp }) => change(d => { d.grps[id] = grp; }),
    'PUT watchlist/order': (q, { ids }) => change(d => { d.order = ids; }),
    'GET backup': backup,
    'POST backup': (q, b) => restore(b),
    'GET rev': () => ({ rev: 0 }),
  };
  return {
    // Answers a request locally, or returns undefined when it belongs to the server.
    handle(path, method, json) {
      const [name, query = ''] = path.split('?');
      return routes[`${method} ${name}`]?.(new URLSearchParams(query), json);
    },
    // The sample list of the site, with this guest's own order, colors and groups.
    apply(list) { sample = list.map(instOf); return arranged(read(), list); },
    // What to take along to a new code, or null when nothing was changed here.
    own() {
      const d = read(), used = d.indicators || [d.drawings, d.flags, d.grps, d.groups].some(x => Object.keys(x).length);
      return d.list || (sample && used) ? backup() : null;
    },
    clear() { sample = null; try { storage().removeItem(KEY); } catch { /* no storage */ } },
  };
}
