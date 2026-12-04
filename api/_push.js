// api/_push.js — 웹 푸시 (외부 라이브러리 없이 RFC 8291 aes128gcm + VAPID)
// VAPID 키는 CRON_SECRET 에서 매번 똑같이 만들어 쓴다 → 키를 따로 저장하거나 화면에 보일 필요 없음
// 구독 목록은 GitHub 변수 PUSH_SUBS (JSON 배열)
import crypto from 'node:crypto';
import * as V from './_ghvars.js';

const b64u = b => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
const expand = (prk, info, len) => hmac(prk, Buffer.concat([Buffer.from(info), Buffer.from([1])])).subarray(0, len);

let VK = null;
export function vapid() {
  if (VK) return VK;
  const sec = process.env.CRON_SECRET || process.env.DASH_PIN || '';
  if (!sec) throw new Error('CRON_SECRET 없음');
  const d = hmac(sec, 'hunter-vapid-v1');
  const ec = crypto.createECDH('prime256v1'); ec.setPrivateKey(d);
  const pub = ec.getPublicKey();   // 65바이트 (04 || x || y)
  const key = crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: b64u(d), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) } });
  VK = { pub, pubB64: b64u(pub), key };
  return VK;
}

function jwt(aud) {
  const { key } = vapid();
  const h = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const p = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:hunter@versuskorea.app' }));
  const sig = crypto.sign('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' });
  return `${h}.${p}.${b64u(sig)}`;
}

export function encrypt(sub, payload) {
  const ua = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const as = crypto.createECDH('prime256v1'); as.generateKeys();
  const asPub = as.getPublicKey(), shared = as.computeSecret(ua);
  const ikm = expand(hmac(auth, shared), Buffer.concat([Buffer.from('WebPush: info\0'), ua, asPub]), 32);
  const salt = crypto.randomBytes(16), prk = hmac(salt, ikm);
  const cek = expand(prk, 'Content-Encoding: aes128gcm\0', 16), nonce = expand(prk, 'Content-Encoding: nonce\0', 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const head = Buffer.alloc(21); salt.copy(head, 0); head.writeUInt32BE(4096, 16); head[20] = asPub.length;
  return Buffer.concat([head, asPub, ct]);
}

export async function readSubs() {
  try { const v = await V.readAll(); const a = JSON.parse(v.PUSH_SUBS || '[]'); return Array.isArray(a) ? a : []; } catch { return []; }
}
export async function saveSubs(a) {
  const v = await V.readAll();
  await V.write('PUSH_SUBS', JSON.stringify(a.slice(-10)), 'PUSH_SUBS' in v);
}

// 텔레그램과 같은 글을 앱 알림으로 (첫 줄 = 제목, 나머지 = 본문). 실패해도 조용히 넘어감
export async function pushAll(text, url = '/dash.html') {
  let subs; try { subs = await readSubs(); } catch { return; }
  if (!subs.length) return;
  const lines = String(text).replace(/<[^>]+>/g, '').split('\n').map(s => s.trim()).filter(Boolean);
  const payload = JSON.stringify({ title: (lines[0] || 'HUNTER').slice(0, 80), body: lines.slice(1).join('\n').slice(0, 300), url });
  const dead = [];
  await Promise.all(subs.map(async s => {
    try {
      const u = new URL(s.endpoint);
      const r = await fetch(s.endpoint, { method: 'POST', body: encrypt(s, payload), headers: {
        'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '3600', Urgency: 'high',
        Authorization: `vapid t=${jwt(`${u.protocol}//${u.host}`)}, k=${vapid().pubB64}`,
      } });
      if (r.status === 404 || r.status === 410) dead.push(s.endpoint);
    } catch { /* 무시 */ }
  }));
  if (dead.length) { try { await saveSubs(subs.filter(s => !dead.includes(s.endpoint))); } catch { /* 무시 */ } }
}
