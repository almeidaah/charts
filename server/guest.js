// Guest access on the web version. Guests start with a sample list and keep their own in the browser:
// nothing is read from or written to the database, and the owner's list is never involved.
import { HttpError } from './errors.js';

const crypto = (symbol, base, quote) => ({ id: `binance:${symbol}`, source: 'binance', symbol, label: symbol, name: `${base} / ${quote}`, type: 'CRYPTOCURRENCY', exchange: 'Binance', currency: quote, tz: 'UTC' });
const yahoo = (symbol, label, name, type, exchange, currency, tz) => ({ id: `yahoo:${symbol}`, source: 'yahoo', symbol, label, name, type, exchange, currency, tz });
const NY = 'America/New_York', SP = 'America/Sao_Paulo', LON = 'Europe/London';
export const SAMPLE = [
  crypto('BTCUSDT', 'BTC', 'USDT'), crypto('ETHUSDT', 'ETH', 'USDT'),
  yahoo('AAPL', 'AAPL', 'Apple Inc.', 'EQUITY', 'NasdaqGS', 'USD', NY),
  yahoo('MSFT', 'MSFT', 'Microsoft Corporation', 'EQUITY', 'NasdaqGS', 'USD', NY),
  yahoo('NVDA', 'NVDA', 'NVIDIA Corporation', 'EQUITY', 'NasdaqGS', 'USD', NY),
  yahoo('PETR4.SA', 'PETR4', 'Petróleo Brasileiro S.A. - Petrobras', 'EQUITY', 'São Paulo', 'BRL', SP),
  yahoo('VALE3.SA', 'VALE3', 'Vale S.A.', 'EQUITY', 'São Paulo', 'BRL', SP),
  yahoo('EURUSD=X', 'EURUSD', 'EUR/USD', 'CURRENCY', 'CCY', 'USD', LON),
  yahoo('^GSPC', 'SPX', 'S&P 500', 'INDEX', 'SNP', 'USD', NY),
  yahoo('^BVSP', 'IBOV', 'IBOVESPA', 'INDEX', 'São Paulo', 'BRL', SP),
  yahoo('GC=F', 'GOLD', 'Gold', 'FUTURE', 'COMEX', 'USD', NY),
];

// The only routes a guest can use: prices and symbols. Everything else stays in the guest's own browser.
const ALLOWED = new Set(['GET /api/status', 'GET /api/watchlist', 'GET /api/quotes', 'GET /api/candles', 'GET /api/icon', 'GET /api/search', 'GET /api/instrument']);
export const guestMay = (method, path) => ALLOWED.has(`${method} ${path}`);

// What a person with a new code starts with, unless they bring their own list.
export const sampleBackup = () => ({ app: 'charts', version: 1, instruments: SAMPLE, watchlist: SAMPLE.map(i => ({ id: i.id, flag: '', grp: '' })), drawings: [], meta: {} });

const ID = /^(yahoo|binance):(\S{1,40})$/;
const TYPE = /^[A-Z]{0,20}$/;
const MAX_QUOTES = 100, MAX_KNOWN = 2000;

// Guests can open any symbol, so its details come from the provider and are remembered for a while.
export function createGuestStore(describe) {
  const known = new Map(SAMPLE.map(i => [i.id, Promise.resolve(i)]));
  return {
    watchlist: async () => SAMPLE.map(i => ({ ...i, flag: '', grp: '' })),
    async instrument(id) {
      const [, source, symbol] = ID.exec(id) ?? [];
      if (!source) return null;
      if (!known.has(id)) {
        if (known.size >= MAX_KNOWN) known.clear();
        const asked = describe(source, symbol);
        known.set(id, asked);
        asked.catch(() => known.delete(id));
      }
      return known.get(id);
    },
  };
}

// The guest's list lives in the browser, which sends it as "TYPE:source:symbol" to ask for prices.
export function guestList(items) {
  if (items.length > MAX_QUOTES) throw new HttpError(400, 'Too many symbols');
  return items.map(text => {
    const i = text.indexOf(':'), type = text.slice(0, i), id = text.slice(i + 1), [, source, symbol] = ID.exec(id) ?? [];
    if (!source || !TYPE.test(type)) throw new HttpError(400, 'Invalid symbol');
    return { id, source, symbol, type };
  });
}

// Protects the price providers from one address asking too much. Kept in memory, so it is approximate.
export function createLimiter({ max = 240, windowMs = 60_000, now = Date.now } = {}) {
  let start = now(), hits = new Map();
  return ip => {
    if (now() - start >= windowMs) { start = now(); hits = new Map(); }
    const n = (hits.get(ip) ?? 0) + 1;
    hits.set(ip, n);
    if (n > max) throw new HttpError(429, 'Too many requests. Wait a minute.');
  };
}
