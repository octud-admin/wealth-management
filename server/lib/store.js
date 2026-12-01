// 공용 모듈 — 저장소(Upstash Redis via Vercel Marketplace), 인증, 네이버 시세, 스냅샷
import { Redis } from '@upstash/redis';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const redis = Redis.fromEnv(); // KV_REST_API_URL / KV_REST_API_TOKEN (Vercel이 자동 주입)

export function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,PUT,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
}
export function handle(fn) {
  return async (req, res) => {
    cors(res);
    if (req.method === 'OPTIONS') return res.status(204).end();
    try { await fn(req, res); }
    catch (e) { res.status(500).json({ error: e.message }); }
  };
}

export const kst = () => new Date(Date.now() + 9 * 3600 * 1000);
export const todayKST = () => kst().toISOString().slice(0, 10);
export const nowKST = () => kst().toISOString().replace('T', ' ').slice(0, 19);

// 토큰 = 만료시각.서명 — 12시간(로그인 유지 30일). PASSWORD·SECRET을 바꾸면 모든 토큰이 무효
const authKey = () => createHash('sha256').update(`${process.env.PASSWORD}::${process.env.SECRET}`).digest();
const sign = p => createHmac('sha256', authKey()).update(p).digest('hex');
export function makeToken(remember = false) { const p = String(Date.now() + (remember ? 30 * 864e5 : 12 * 3600e3)); return p + '.' + sign(p); }
export function authed(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return false;
  const [p, sig] = h.slice(7).split('.');
  if (!p || !sig || !(Number(p) > Date.now())) return false;
  const want = sign(p);
  return sig.length === want.length && timingSafeEqual(Buffer.from(sig), Buffer.from(want));
}
export function requireAuth(req, res) { if (authed(req)) return true; res.status(401).json({ error: 'unauthorized' }); return false; }

// ---------- 네이버 시세 ----------
const num = v => Number(String(v ?? '').replace(/[^\d.]/g, ''));
export async function fetchPrices(codes) {
  const out = {};
  try {
    const r = await fetch(`https://polling.finance.naver.com/api/realtime/domestic/stock/${codes.join(',')}`, {
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json', Referer: 'https://finance.naver.com/' },
    });
    const d = await r.json();
    for (const it of d?.datas || []) { const p = num(it.closePrice || it.nv); if (p) out[it.itemCode] = p; }
  } catch (e) {}
  for (const c of codes.filter(c => !out[c])) {
    try {
      const r = await fetch(`https://m.stock.naver.com/api/stock/${c}/basic`, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
      const d = await r.json(); const p = num(d.closePrice); if (p) out[c] = p;
    } catch (e) {}
  }
  return out;
}

// ---------- 벤치마크 지수 (코스피·S&P 500) ----------
const H = { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json', Referer: 'https://finance.naver.com/' };
async function firstNum(urls, pick) {
  for (const u of urls) { try { const r = await fetch(u, { headers: H }); const d = await r.json(); const v = num(pick(d)); if (v) return v; } catch (e) {} }
  return 0;
}
export async function fetchBenchmarks() {
  const kospi = await firstNum(
    ['https://polling.finance.naver.com/api/realtime/domestic/index/KOSPI', 'https://m.stock.naver.com/api/index/KOSPI/basic'],
    d => d?.datas?.[0]?.closePrice ?? d?.closePrice);
  const sp = await firstNum(
    ['https://api.stock.naver.com/index/.INX/basic', 'https://polling.finance.naver.com/api/realtime/worldstock/index/.INX'],
    d => d?.closePrice ?? d?.datas?.[0]?.closePrice);
  return { kospi, sp };
}

// ---------- 환율 (USD/KRW) ----------
// 당일: 네이버 환율 → 실패 시 ECB(frankfurter). 과거: frankfurter 일별 구간 조회 (ECB 고시, 주말·휴일 없음 → 직전 영업일 값으로 보간은 클라이언트에서)
export async function fetchUsdKrw() {
  const v = await firstNum(
    ['https://m.stock.naver.com/front-api/marketIndex/productDetail?category=exchange&reutersCode=FX_USDKRW',
     'https://api.stock.naver.com/marketindex/exchange/FX_USDKRW'],
    d => d?.result?.closePrice ?? d?.closePrice ?? d?.result?.calcPrice);
  if (v) return v;
  try { const r = await fetch('https://api.frankfurter.app/latest?from=USD&to=KRW'); const d = await r.json(); return Number(d?.rates?.KRW) || 0; } catch (e) { return 0; }
}
export const getFx = async () => (await redis.get('fx')) || {};
export async function ensureFx(from) {
  const fx = await getFx();
  const today = todayKST();
  const dates = Object.keys(fx).sort();
  const start = dates.length && dates[0] <= from ? dates[dates.length - 1] : from;
  if (start < today) {
    try {
      const r = await fetch(`https://api.frankfurter.app/${start}..${today}?from=USD&to=KRW`);
      const d = await r.json();
      for (const [date, rates] of Object.entries(d?.rates || {})) { const v = Number(rates?.KRW); if (v) fx[date] = v; }
    } catch (e) {}
  }
  if (!fx[today]) { const v = await fetchUsdKrw(); if (v) fx[today] = v; }
  await redis.set('fx', fx);
  return fx;
}

// ---------- 일별 종가 (네이버 일봉) ----------
// fchart siseJson: [['날짜','시가','고가','저가','종가','거래량','외국인소진율'], ['20250801', ...], ...]
export async function fetchDailyCloses(code, fromYmd, toYmd) {
  const out = {};
  try {
    const r = await fetch(`https://fchart.stock.naver.com/siseJson.nhn?symbol=${code}&requestType=1&startTime=${fromYmd}&endTime=${toYmd}&timeframe=day`, { headers: H });
    const txt = await r.text();
    const rows = JSON.parse(txt.replace(/'/g, '"').replace(/,\s*]/g, ']'));
    for (const row of rows.slice(1)) { const d = String(row[0]); const c = Number(row[4]); if (/^\d{8}$/.test(d) && c) out[`${d.slice(0,4)}-${d.slice(4,6)}-${d.slice(6,8)}`] = c; }
  } catch (e) {}
  if (!Object.keys(out).length) {
    try {
      const r = await fetch(`https://api.stock.naver.com/chart/domestic/item/${code}/day?startDateTime=${fromYmd}0000&endDateTime=${toYmd}2359`, { headers: H });
      const d = await r.json();
      for (const it of d || []) { const ld = String(it.localDate || ''); const c = Number(it.closePrice); if (/^\d{8}$/.test(ld) && c) out[`${ld.slice(0,4)}-${ld.slice(4,6)}-${ld.slice(6,8)}`] = c; }
    } catch (e) {}
  }
  return out;
}
export async function ensureCloses(codes, from) {
  const today = todayKST();
  const all = (await redis.get('closes')) || {};
  let changed = false;
  for (const code of codes) {
    const have = all[code] || {};
    const dates = Object.keys(have).sort();
    const start = dates.length && dates[0] <= from ? dates[dates.length - 1] : from;
    if (start <= today) {
      const got = await fetchDailyCloses(code, start.replace(/-/g, ''), today.replace(/-/g, ''));
      if (Object.keys(got).length) { all[code] = { ...have, ...got }; changed = true; }
    }
  }
  if (changed) await redis.set('closes', all);
  const res = {};
  for (const code of codes) { res[code] = {}; for (const [d, c] of Object.entries(all[code] || {})) if (d >= from) res[code][d] = c; }
  return res;
}

// ---------- 벤치마크 일별 지수 (코스피 = 네이버 일봉 KOSPI · S&P 500 = 네이버 해외지수 일봉 → 실패 시 stooq ^spx CSV) ----------
async function fetchSpDaily(fromYmd, toYmd) {
  const out = {};
  try {
    const r = await fetch(`https://api.stock.naver.com/chart/foreign/index/.INX?periodType=dayCandle&startDateTime=${fromYmd}0000&endDateTime=${toYmd}2359`, { headers: H });
    const d = await r.json();
    for (const it of (Array.isArray(d) ? d : d?.priceInfos || [])) { const ld = String(it.localDate || it.localDateTime || '').slice(0, 8); const c = num(it.closePrice); if (ld.length === 8 && c) out[`${ld.slice(0, 4)}-${ld.slice(4, 6)}-${ld.slice(6, 8)}`] = c; }
  } catch (e) {}
  // 네이버 해외지수 일봉은 최근 ~6개월만 주므로, 요청 시작일보다 늦게 시작하면 나머지를 stooq에서 채움
  const first = Object.keys(out).sort()[0];
  const fromIso = `${fromYmd.slice(0, 4)}-${fromYmd.slice(4, 6)}-${fromYmd.slice(6, 8)}`;
  if (first && first <= fromIso) return out;
  try {
    const r = await fetch(`https://stooq.com/q/d/l/?s=^spx&d1=${fromYmd}&d2=${toYmd}&i=d`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const txt = await r.text();
    for (const line of txt.split('\n').slice(1)) { const [date, , , , close] = line.split(','); const c = Number(close); if (/^\d{4}-\d{2}-\d{2}$/.test(date) && c && !out[date]) out[date] = c; }
  } catch (e) {}
  const first2 = Object.keys(out).sort()[0];
  if (first2 && first2 <= fromIso) return out;
  try { // Yahoo Finance ^GSPC 일봉
    const p1 = Math.floor(Date.UTC(+fromYmd.slice(0, 4), +fromYmd.slice(4, 6) - 1, +fromYmd.slice(6, 8)) / 1000), p2 = Math.floor(Date.now() / 1000);
    const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/%5EGSPC?period1=${p1}&period2=${p2}&interval=1d`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const d = await r.json();
    const res = d?.chart?.result?.[0]; const ts = res?.timestamp || [], cl = res?.indicators?.quote?.[0]?.close || [];
    ts.forEach((t, i) => { const c = Number(cl[i]); if (!c) return; const date = new Date((t - 5 * 3600) * 1000).toISOString().slice(0, 10); if (!out[date]) out[date] = Math.round(c * 100) / 100; });
  } catch (e) {}
  return out;
}
export async function ensureIndex(from) {
  const today = todayKST();
  const all = (await redis.get('index')) || { kospi: {}, sp: {} };
  let changed = false;
  for (const key of ['kospi', 'sp']) {
    const have = all[key] || {};
    const dates = Object.keys(have).sort();
    // 저장분이 요청 시작일을 덮지 못하면(과거 구간 비어 있음) 시작일부터 다시 받음
    const start = dates.length && dates[0] <= from ? dates[dates.length - 1] : from;
    if (start <= today) {
      const got = key === 'kospi' ? await fetchDailyCloses('KOSPI', start.replace(/-/g, ''), today.replace(/-/g, '')) : await fetchSpDaily(start.replace(/-/g, ''), today.replace(/-/g, ''));
      if (Object.keys(got).length) { all[key] = { ...have, ...got }; changed = true; }
    }
  }
  if (changed) await redis.set('index', all);
  const res = { kospi: {}, sp: {} };
  for (const key of ['kospi', 'sp']) for (const [d, c] of Object.entries(all[key] || {})) if (d >= from) res[key][d] = c;
  return res;
}

// ---------- 자산배분 펀드 비교군 (PRPFX·ALLW·AOR, 분배금 포함 수정종가) + 보유 ETF 분배금 ----------
// Yahoo v8 chart (query1 → query2) → 실패 시 stooq 종가. 수정종가는 분배 때마다 과거값이 다시 계산되므로 증분 병합하지 않고 통째로 갱신(캐시 6시간)
export const PEERS = ['PRPFX', 'ALLW', 'AOR'];
async function fetchYahoo(symbol, fromIso) {
  const p1 = Math.floor(Date.parse(fromIso + 'T00:00:00Z') / 1000) - 10 * 86400, p2 = Math.floor(Date.now() / 1000) + 86400;
  for (const host of ['query1', 'query2']) {
    try {
      const r = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${p1}&period2=${p2}&interval=1d&events=div&includeAdjustedClose=true`, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
      if (!r.ok) continue;
      const res = (await r.json())?.chart?.result?.[0];
      if (!res) continue;
      const off = Number(res.meta?.gmtoffset) || 0, day = t => new Date((t + off) * 1000).toISOString().slice(0, 10);
      const ts = res.timestamp || [], cl = res.indicators?.quote?.[0]?.close || [], adj = res.indicators?.adjclose?.[0]?.adjclose || [];
      const close = {}, adjc = {}, div = {};
      ts.forEach((t, i) => { const k = day(t), c = Number(cl[i]), a = Number(adj[i]); if (c) close[k] = c; if (a) adjc[k] = Math.round(a * 10000) / 10000; });
      for (const e of Object.values(res.events?.dividends || {})) { const a = Number(e?.amount); if (a && e.date) div[day(e.date)] = a; }
      return { close, adj: adjc, div };
    } catch (e) {}
  }
  return null;
}
async function fetchStooq(symbol, fromIso) {
  const out = {};
  try {
    const r = await fetch(`https://stooq.com/q/d/l/?s=${symbol.toLowerCase()}.us&d1=${fromIso.replace(/-/g, '')}&d2=${todayKST().replace(/-/g, '')}&i=d`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    for (const line of (await r.text()).split('\n').slice(1)) { const [date, , , , close] = line.split(','); const c = Number(close); if (/^\d{4}-\d{2}-\d{2}$/.test(date) && c) out[date] = c; }
  } catch (e) {}
  return out;
}
export async function ensurePeers(from) {
  const cache = (await redis.get('peers')) || {};
  if (cache.data && cache.from <= from && Date.now() - (cache.at || 0) < 6 * 3600 * 1000) return cache.data;
  const start = cache.from && cache.from < from ? cache.from : from;
  const data = {};
  await Promise.all(PEERS.map(async sym => {
    const y = await fetchYahoo(sym, start);
    if (y && Object.keys(y.adj).length) { data[sym] = y.adj; return; }
    const sq = await fetchStooq(sym, start);
    if (Object.keys(sq).length) data[sym] = sq; else if (cache.data?.[sym]) data[sym] = cache.data[sym];
  }));
  if (Object.keys(data).length) await redis.set('peers', { at: Date.now(), from: start, data });
  return data;
}
// 국내 ETF 분배금 { code: { 배당락일: 주당 금액(원) } } — 정책 벤치마크 총수익 계산용 (캐시 24시간)
export async function ensureDivs(codes, from) {
  const cache = (await redis.get('divs')) || {};
  const ok = new Set(cache.ok || []);
  if (cache.data && cache.from <= from && Date.now() - (cache.at || 0) < 24 * 3600 * 1000 && codes.every(c => ok.has(c))) return { data: cache.data, ok: true };
  const data = { ...(cache.data || {}) };
  const got = new Set();
  await Promise.all(codes.map(async c => { const y = await fetchYahoo(`${c}.KS`, from); if (y) { data[c] = y.div; got.add(c); } }));
  await redis.set('divs', { at: Date.now(), from, data, ok: [...got] });
  return { data, ok: codes.every(c => got.has(c)) };
}

// ---------- 저장소 ----------
export const getState = () => redis.get('state');
export const putState = state => redis.set('state', state);
export const getDaily = async () => (await redis.get('daily')) || [];
export const getHistory = async () => (await redis.get('history')) || [];

export async function appendHistory(entry) {
  const list = await getHistory();
  list.unshift(entry);
  if (list.length > 2000) list.length = 2000;
  await redis.set('history', list);
  await redis.set(`snap:${entry.ts}`, entry.after); // 변경 시점 전체 스냅샷 (복구용)
}
export async function appendDaily(row) {
  const list = await getDaily();
  const i = list.findIndex(r => r.date === row.date);
  if (i >= 0) list[i] = row; else list.push(row);
  list.sort((a, b) => a.date.localeCompare(b.date));
  await redis.set('daily', list);
  return list;
}
export async function snapshot(state) {
  const codes = (state.assets || []).map(a => a.code);
  const prices = codes.length ? await fetchPrices(codes) : {};
  let total = 0;
  const assets = state.assets.map(a => { const price = prices[a.code] || a.price; total += price * a.held; return { ...a, price }; });
  const cash = Number(state.cash) || 0; total += cash; // 순자산 = ETF 평가 + 예수금
  const { kospi, sp } = await fetchBenchmarks();
  const date = todayKST();
  const usdkrw = await fetchUsdKrw();
  if (usdkrw) { const fx = await getFx(); fx[date] = usdkrw; await redis.set('fx', fx); }
  const row = { date, total: Math.round(total), cash, kospi, sp, usdkrw, invested: state.invested || 0, prices: Object.fromEntries(assets.map(a => [a.code, a.price])) };
  await appendDaily(row);
  await putState({ ...state, assets, live: true, priceAsOf: `${date} 마감`, updatedAt: Date.now() });
  return row;
}

export function toCSV(rows, cols) {
  const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  return [cols.map(esc).join(','), ...rows.map(r => cols.map(c => esc(r[c])).join(','))].join('\n');
}
