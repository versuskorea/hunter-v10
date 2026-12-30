// api/mzproxy.js — 메리츠 Open API 중계 (스나이퍼 봇이 GitHub에서 메리츠에 못 붙을 때만 씀)
// 주소: /api/mz/<키>/<메리츠 경로>  (vercel.json rewrite → 여기)
// <키> = sha256("mzproxy:" + 앱키) 앞 32자. Vercel에 있는 메리츠 앱키로 만든 값과 맞아야만 중계한다.
// 메리츠 운영 서버로만 보낸다 — 다른 곳으로는 못 보냄. 앱키·시크릿·토큰은 저장하지 않는다.
import crypto from 'crypto';

const BASE = 'https://openapi.imeritz.com:9443';
const PASS_REQ = ['authorization', 'content-type', 'mac_address', 'tr_cont', 'tr_cont_key', 'accept'];
const DROP_RES = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection']);

export const config = { maxDuration: 30 };

function keyOk(k) {
  k = String(k || '');
  if (k.length !== 32) return false;
  for (const env of ['MERITZ_APP_KEY', 'MERITZ2_APP_KEY']) {
    const ak = (process.env[env] || '').trim();
    if (!ak) continue;
    const h = crypto.createHash('sha256').update('mzproxy:' + ak).digest('hex').slice(0, 32);
    if (crypto.timingSafeEqual(Buffer.from(h), Buffer.from(k))) return true;
  }
  return false;
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => resolve(Buffer.alloc(0)));
  });
}

export default async function handler(req, res) {
  const q = req.query || {};
  if (!keyOk(q.k)) return res.status(403).json({ rsp_cd: 'PROXY403', rsp_msg: 'proxy key mismatch' });
  const p = Array.isArray(q.p) ? q.p.join('/') : String(q.p || '');
  if (!/^[A-Za-z0-9/_\-.]+$/.test(p) || p.includes('..')) return res.status(400).json({ rsp_cd: 'PROXY400', rsp_msg: 'bad path' });

  // 원래 쿼리스트링에서 k·p 는 빼고 넘긴다
  const u = new URL(req.url, 'http://x');
  u.searchParams.delete('k'); u.searchParams.delete('p');
  const qs = u.searchParams.toString();
  const url = `${BASE}/${p}${qs ? '?' + qs : ''}`;

  const headers = {};
  for (const h of PASS_REQ) if (req.headers[h] != null) headers[h] = req.headers[h];

  let body;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    let raw = await readBody(req);
    if (!raw.length && req.body != null) {          // 런타임이 이미 읽었으면 다시 만든다
      const ct = String(req.headers['content-type'] || '');
      raw = Buffer.from(typeof req.body === 'string' ? req.body
        : /urlencoded/.test(ct) ? new URLSearchParams(req.body).toString() : JSON.stringify(req.body));
    }
    body = raw;
  }

  try {
    const r = await fetch(url, { method: req.method, headers, body, signal: AbortSignal.timeout(25000) });
    r.headers.forEach((v, k) => { if (!DROP_RES.has(k.toLowerCase())) res.setHeader(k, v); });
    const buf = Buffer.from(await r.arrayBuffer());
    return res.status(r.status).send(buf);
  } catch (e) {
    return res.status(502).json({ rsp_cd: 'PROXY502', rsp_msg: String(e && e.message || e).slice(0, 200) });
  }
}
