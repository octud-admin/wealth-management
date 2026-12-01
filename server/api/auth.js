import { handle, makeToken, redis } from '../lib/store.js';
import { createHash, timingSafeEqual } from 'node:crypto';
// 로그인 — IP당 15분에 5회 실패 · 전체 1시간에 50회 실패면 잠금(429). 토큰 12시간, 로그인 유지 30일
const same = (a, b) => timingSafeEqual(createHash('sha256').update(String(a)).digest(), createHash('sha256').update(String(b)).digest());
export default handle(async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '?').split(',')[0].trim();
  const kIp = 'authfail:' + ip, kAll = 'authfail:all';
  const [nIp, nAll] = await Promise.all([redis.get(kIp), redis.get(kAll)]);
  if (Number(nIp) >= 5 || Number(nAll) >= 50) return res.status(429).json({ error: 'too many attempts' });
  const { password, remember } = req.body || {};
  if (!password || !process.env.PASSWORD || !same(password, process.env.PASSWORD)) {
    if ((await redis.incr(kIp)) === 1) await redis.expire(kIp, 900);
    if ((await redis.incr(kAll)) === 1) await redis.expire(kAll, 3600);
    return res.status(401).json({ error: 'invalid password' });
  }
  await redis.del(kIp);
  res.json({ token: makeToken(!!remember) });
});
