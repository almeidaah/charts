// Yahoo Finance: stocks (US, B3 and other exchanges), ETFs, indices, forex, futures and crypto.
import { createClient, ProviderError } from './http.js';
import { BASE_SECONDS, localDay } from '../timeframes.js';

const HOST = 'https://query1.finance.yahoo.com';
const getJson = createClient({ name: 'Yahoo', concurrency: 3, headers: { 'User-Agent': 'Mozilla/5.0' } });
// Separate queue, so the list never holds back the open chart.
const getFast = createClient({ name: 'Yahoo', concurrency: 12, headers: { 'User-Agent': 'Mozilla/5.0' } });

// How far back Yahoo goes on each timeframe.
const MAX_DAYS = { '1m': 7, '5m': 59, '15m': 59, '30m': 59, '1h': 729 };
export const QUOTE_TTL = 9_500; // ms between quote requests
const SESSION_TYPES = ['EQUITY', 'ETF', 'INDEX'];
const DAY_ONLY_WEEKDAYS = ['CURRENCY', 'FUTURE'];

const chartUrl = (symbol, params) =>
  `${HOST}/v8/finance/chart/${encodeURIComponent(symbol)}?${new URLSearchParams(params)}`;

async function chart(symbol, params) {
  const j = await getJson(chartUrl(symbol, params));
  const r = j.chart?.result?.[0];
  if (!r) throw new ProviderError(`Yahoo: ${j.chart?.error?.description ?? 'empty response'}`, 404);
  return r;
}

const TYPES = ['EQUITY', 'ETF', 'INDEX', 'CURRENCY', 'CRYPTOCURRENCY', 'FUTURE', 'MUTUALFUND'];

export async function search(text) {
  const j = await getJson(`${HOST}/v1/finance/search?${new URLSearchParams({ q: text, quotesCount: 15, newsCount: 0 })}`);
  return (j.quotes ?? []).filter(q => q.symbol && TYPES.includes(q.quoteType)).map(q => ({
    id: `yahoo:${q.symbol}`, source: 'yahoo', symbol: q.symbol, label: labelFor(q.symbol),
    name: (q.longname || q.shortname || '').trim(), type: q.quoteType, exchange: q.exchDisp ?? '',
  }));
}

const NICE = { 'GC=F': 'GOLD', 'SI=F': 'SILVER', 'CL=F': 'WTI', 'BZ=F': 'BRENT', 'HG=F': 'COPPER', 'NG=F': 'NATGAS', '^BVSP': 'IBOV', '^GSPC': 'SPX', '^IXIC': 'NASDAQ', '^NDX': 'NDX', '^DJI': 'DJI', '^VIX': 'VIX' };
function labelFor(symbol) {
  if (NICE[symbol]) return NICE[symbol];
  if (/^[A-Z]{3}=X$/.test(symbol)) return 'USD' + symbol.slice(0, 3); // BRL=X is the dollar in reais
  return symbol.replace(/\.SA$/, '').replace(/=X$/, '').replace(/-USD$/, 'USD');
}

// Yahoo sometimes answers with another name (BRL=X / USDBRL=X); what was asked for always wins.
export async function describe(symbol) {
  const { meta: m } = await chart(symbol, { interval: '1d', range: '5d' });
  return {
    id: `yahoo:${symbol}`, source: 'yahoo', symbol, label: labelFor(symbol),
    name: m.longName || m.shortName || m.symbol, type: m.instrumentType ?? '',
    exchange: m.fullExchangeName ?? '', currency: m.currency ?? '', tz: m.exchangeTimezoneName ?? 'UTC',
  };
}

// Turns the response into clean bars: no gaps, no duplicates, and with the live bar
// (which Yahoo returns with an odd timestamp) merged into the bar it belongs to.
export function normalize(result, tf, inst) {
  const ts = result.timestamp ?? [];
  const q = result.indicators?.quote?.[0] ?? {};
  const meta = result.meta ?? {};
  const step = BASE_SECONDS[tf];
  const out = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i], c = q.close?.[i], rawH = q.high?.[i], rawL = q.low?.[i];
    if (o == null || c == null || rawH == null || rawL == null) continue;
    const r = { t: ts[i], o, c, h: Math.max(o, c, rawH), l: Math.min(o, c, rawL), v: q.volume?.[i] ?? 0 };
    const prev = out.at(-1);
    let merge = false;
    if (tf === '1d') {
      r.t = localDay(ts[i], inst.tz);
      const wd = new Date(r.t * 1000).getUTCDay();
      if (DAY_ONLY_WEEKDAYS.includes(inst.type) && (wd === 0 || wd === 6)) continue;
      merge = prev && prev.t === r.t;
    } else if (prev) {
      // Aligns the live bar with the others (US stocks open at :30, for example).
      const phase = prev.t % step;
      if (i === ts.length - 1) r.t = Math.floor((r.t - phase) / step) * step + phase;
      const isCloseMark = i === ts.length - 1 && r.v === 0 && r.o === r.c && SESSION_TYPES.includes(inst.type)
        && Math.abs(ts[i] - (meta.regularMarketTime ?? 0)) <= 120;
      merge = r.t - prev.t < step || (isCloseMark && r.t - prev.t <= step);
    }
    if (merge) {
      prev.h = Math.max(prev.h, r.h);
      prev.l = Math.min(prev.l, r.l);
      prev.c = r.c;
      prev.v = Math.max(prev.v, r.v);
    } else if (!prev || r.t > prev.t) out.push(r);
  }
  return out;
}

// since = null downloads everything available; otherwise only from there on.
export async function history(inst, tf, since) {
  const now = Math.floor(Date.now() / 1000);
  const oldest = tf === '1d' ? -3e9 : now - MAX_DAYS[tf] * 86400;
  const period1 = Math.max(since ?? oldest, oldest);
  const r = await chart(inst.symbol, {
    interval: tf, period1: Math.floor(period1), period2: now + 86400, includePrePost: false,
  });
  return normalize(r, tf, inst);
}

// Yahoo repeats a batch answer for about 45 seconds, but a single symbol only for about 10.
// So the batch is the base, and symbols trading right now get their own request on top.
const TRADING = 30 * 60;       // seconds since the last trade (B3 arrives 15 minutes late)
const FAST_PAUSE = 5 * 60_000; // after a rate limit, only the batch for a while
let fastAfter = 0;

export const isTrading = (q, now = Date.now() / 1000) => q?.last != null && q.ext == null && q.time != null && now - q.time < TRADING;

// Newer price from the single-symbol answer; the previous close stays the one from the batch.
export function applyFast(q, meta) {
  const last = meta?.regularMarketPrice, time = meta?.regularMarketTime;
  if (!(last > 0)) return q;
  if (!(time >= q.time)) return { ...q, live: true }; // the batch happens to be newer
  const prev = q.chg == null ? null : q.last - q.chg;
  return { ...q, last, time, live: true, chg: prev ? last - prev : null, pct: prev ? (last / prev - 1) * 100 : null };
}

// Some requests hang at random. The list waits a moment for all of them; a late answer is kept for the next round.
const FAST_WAIT = 1500;
const atMost = (ms, work) => {
  let timer;
  return Promise.race([work, new Promise(r => { timer = setTimeout(r, ms); })]).finally(() => clearTimeout(timer));
};
const metas = new Map();    // symbol -> latest single-symbol answer
const asking = new Set();

async function ask(symbol) {
  if (asking.has(symbol) || Date.now() < fastAfter) return;
  asking.add(symbol);
  try {
    const j = await getFast(chartUrl(symbol, { range: '1d', interval: '1d' }), { timeout: 2500, retries: 0 });
    const meta = j.chart?.result?.[0]?.meta;
    if (meta) metas.set(symbol, meta);
  } catch (e) { if (e.status === 429) fastAfter = Date.now() + FAST_PAUSE; } // the batch price stays
  finally { asking.delete(symbol); }
}

async function freshen(out, instruments) {
  const open = instruments.filter(i => isTrading(out[i.id]));
  await atMost(FAST_WAIT, Promise.all(open.map(i => ask(i.symbol))));
  for (const i of open) out[i.id] = applyFast(out[i.id], metas.get(i.symbol));
}

// The batch changes slowly, so when it hangs the previous one (under 2 minutes old) is used instead.
const BATCH_WAIT = 1000, BATCH_KEEP = 2 * 60_000;
const batches = new Map(); // symbols -> { at, data }

async function batch(symbols) {
  const old = batches.get(symbols);
  const work = getJson(`${HOST}/v8/finance/spark?symbols=${symbols}&range=1d&interval=1d`, { timeout: 4000 })
    .then(data => { if (batches.size > 50) batches.clear(); batches.set(symbols, { at: Date.now(), data }); return data; });
  if (!old || Date.now() - old.at > BATCH_KEEP) return work;
  return (await atMost(BATCH_WAIT, work.catch(() => null))) ?? old.data;
}

// Batch quotes (Yahoo accepts up to 20 per request).
export async function quotes(instruments) {
  const out = {};
  const chunks = [];
  for (let i = 0; i < instruments.length; i += 20) chunks.push(instruments.slice(i, i + 20));
  await Promise.all(chunks.map(async list => {
    try {
      const symbols = list.map(i => encodeURIComponent(i.symbol)).join(',');
      const j = await batch(symbols);
      for (const inst of list) out[inst.id] = parseQuote(j[inst.symbol], inst);
    } catch (e) { for (const inst of list) out[inst.id] = { error: e.message }; }
  }));
  await freshen(out, instruments);
  return out;
}

export function parseQuote(s, inst) {
  const close = s?.close?.findLast(x => x != null) ?? null;
  const full = s?.fulldayPrice ?? null;
  if (close == null && full == null) return { error: 'Yahoo: no quote right now' };
  const gap = close && full ? (full / close - 1) * 100 : 0;
  const isExt = SESSION_TYPES.includes(inst.type) && inst.type !== 'INDEX' && Math.abs(gap) >= 0.02;
  const last = isExt ? close : (full ?? close);
  const prev = s.chartPreviousClose;
  return {
    last, chg: prev ? last - prev : null, pct: prev ? (last / prev - 1) * 100 : null,
    ext: isExt ? gap : null, time: s.timestamp?.at(-1) ?? null,
  };
}