// api/push.js — 앱 알림(웹 푸시)
//   GET  ?key=1                 → VAPID 공개키 (구독 만들 때 필요, 공개해도 되는 값)
//   GET  ?icon=192|512          → 앱 아이콘 (vercel.json rewrites)
//   POST {sub}      (PIN 필요)   → 이 기기 구독 저장
//   POST {test:1}   (PIN 필요)   → 시험 알림
//   POST {off: endpoint} (PIN)   → 이 기기 구독 해제
import { vapid, readSubs, saveSubs, pushAll } from './_push.js';

const ICON192 = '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';
const ICON = { 192: ICON192, 512: ICON192 };

function safeEq(a, b) {
  a = String(a || ''); b = String(b || '');
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET' && req.query && ICON[req.query.icon]) {
      res.setHeader('Content-Type', 'image/png'); res.setHeader('Cache-Control', 'public, max-age=604800');
      return res.status(200).send(Buffer.from(ICON[req.query.icon], 'base64'));
    }
    if (req.method === 'GET') return res.status(200).json({ ok: true, key: vapid().pubB64 });
    const pin = (process.env.DASH_PIN || '').trim();
    if (!pin || !safeEq(String(req.headers['x-pin'] || ''), pin)) return res.status(401).json({ ok: false, error: 'PIN 이 틀려요' });
    const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    if (b.sub && b.sub.endpoint && b.sub.keys) {
      const subs = (await readSubs()).filter(s => s.endpoint !== b.sub.endpoint);
      subs.push({ endpoint: b.sub.endpoint, keys: { p256dh: b.sub.keys.p256dh, auth: b.sub.keys.auth } });
      await saveSubs(subs);
      await pushAll('🔔 HUNTER 앱 알림이 켜졌어요\n조건주문·돌파 알림이 이 기기로도 와요');
      return res.status(200).json({ ok: true, n: subs.length });
    }
    if (b.off) { const subs = (await readSubs()).filter(s => s.endpoint !== b.off); await saveSubs(subs); return res.status(200).json({ ok: true, n: subs.length }); }
    if (b.test) { await pushAll('🔔 시험 알림\n앱 알림이 잘 와요'); return res.status(200).json({ ok: true }); }
    return res.status(400).json({ ok: false, error: '할 일 없음' });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 200) });
  }
}
