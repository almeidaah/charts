// People who use the web version with a code of their own. The site makes the code up, so it is hard to guess.
// Only a fingerprint of it is stored: a lost code cannot be recovered.
import { createHash, randomBytes } from 'node:crypto';
import { HttpError } from './errors.js';

const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // no I, L, O or U, which are easy to misread
const LENGTH = 12; // 60 random bits
export const LIMITS = { symbols: 100, instruments: 1000, bytes: 1_000_000, changes: 5000, meta: 20_000, perDay: 5, accounts: 500 };

export const newCode = () => [...randomBytes(LENGTH)].map(b => LETTERS[b & 31]).join('').replace(/.{4}(?=.)/g, '$&-');

// The fingerprint of a typed code, or null when it does not look like one. Case, spaces and dashes do not matter.
export function accountOf(text) {
  if (typeof text !== 'string' || text.length > 40) return null;
  const code = text.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (code.length !== LENGTH || [...code].some(c => !LETTERS.includes(c))) return null;
  return createHash('sha256').update('charts-code|' + code).digest('hex').slice(0, 32);
}

// The same store, refusing what goes over the limits of one person.
export function limited(store, max = LIMITS) {
  const full = what => { throw new HttpError(413, `There is no room for more ${what} here.`); };
  const size = drawings => drawings.reduce((n, d) => n + JSON.stringify(d).length, 0);
  const room = async () => {
    const u = await store.usage();
    if (u.symbols >= max.symbols || u.instruments >= max.instruments) full(`symbols (up to ${max.symbols})`);
  };
  return {
    ...store,
    saveInstrument: async i => { await room(); return store.saveInstrument(i); },
    addToWatchlist: async id => { await room(); return store.addToWatchlist(id); },
    reorderWatchlist: ids => store.reorderWatchlist(ids.slice(0, max.symbols)),
    changeDrawings: async (id, put, del) => {
      if (put.length + del.length > max.changes) throw new HttpError(413, 'Too many changes at once');
      if (put.length && (await store.usage()).bytes + size(put) > max.bytes) full('drawings');
      return store.changeDrawings(id, put, del);
    },
    setMeta: async (key, value) => {
      if (value.length > max.meta) full('settings');
      return store.setMeta(key, value);
    },
    importAll: async b => {
      const used = new Set([...b.watchlist, ...b.drawings].map(x => x.id)), instruments = b.instruments.filter(i => used.has(i.id));
      const [u, here] = [await store.usage(), new Set((await store.watchlist()).map(i => i.id))];
      if (new Set([...here, ...b.watchlist.map(w => w.id)]).size > max.symbols || u.instruments + instruments.length > max.instruments) full(`symbols (up to ${max.symbols})`);
      if (u.bytes + size(b.drawings.map(d => d.data)) > max.bytes) full('drawings');
      return store.importAll({ ...b, instruments });
    },
  };
}
