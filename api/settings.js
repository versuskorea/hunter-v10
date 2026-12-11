// api/settings.js — 헌터 설정 읽기·쓰기 (PIN 필요). 주문은 내지 않고 봇 설정 칸만 바꾼다.
//   GET  → 지금 값
//   POST { set: { 이름: 값 } }      → sniper-bot 저장소 Variables 저장 (허용된 이름만)
//   POST { seed: 숫자 }             → sniper-bot state/config.json 의 seed (스나이퍼 장부 시드) 변경
//   POST { waveReset: true }        → sniper-bot state/wave.json 보유 기록만 비움 (실현손익·기록은 유지)
import * as V from './_ghvars.js';

const OWNER = 'versuskorea', REPO = 'sniper-bot';
const ALLOW = {
  EXTRA_SHARES: v => String(Math.trunc(Number(v))),
  WAVE_CASH: v => { const x = Number(v); if (!(x >= 0 && x <= 1)) throw new Error('WAVE_CASH 는 0~1'); return String(x); },
  WAVE_MODE: v => { const x = String(v).toUpperCase(); if (!['OFF', 'PAPER', 'LIVE'].includes(x)) throw new Error('WAVE_MODE 는 OFF/PAPER/LIVE'); return x; },
  BO_MODE: v => { const x = String(v).toUpperCase(); if (!['OFF', 'PAPER', 'LIVE'].includes(x)) throw new Error('BO_MODE 는 OFF/PAPER/LIVE'); return x; },
  NIGHT_MODE: v => { const x = String(v).toUpperCase(); if (!['OFF', 'PAPER', 'LIVE'].includes(x)) throw new Error('NIGHT_MODE 는 OFF/PAPER/LIVE'); return x; },
  NIGHT_W_UP: v => { const x = Number(v); if (!(x >= 0 && x <= 1)) throw new Error('0~1'); return String(x); },
  NIGHT_W_DN: v => { const x = Number(v); if (!(x >= 0 && x <= 1)) throw new Error('0~1'); return String(x); },
  NIGHT_CAP: v => { const x = Number(v); if (!(x > 0 && x <= 1)) throw new Error('NIGHT_CAP 는 0~1'); return String(x); },
  WAVE_RES: v => { const x = Number(v); if (!(x >= 0 && x <= 1)) throw new Error('WAVE_RES 는 0~1'); return String(x); },
  BO_W_ATK: v => { const x = Number(v); if (!(x >= 0 && x <= 1)) throw new Error('0~1'); return String(x); },
  BO_W_DEF: v => { const x = Number(v); if (!(x >= 0 && x <= 1)) throw new Error('0~1'); return String(x); },
  BO_VOLT: v => { const x = Number(v); if (!(x >= 0 && x <= 0.3)) throw new Error('BO_VOLT 는 0~0.3'); return String(x); },
  BO_SOXS_W: v => { const x = Number(v); if (!(x >= 0 && x <= 1)) throw new Error('0~1'); return String(x); },
  WAVE_KEEP: v => (String(v) === '0' ? '0' : '1'),
  // 웅덩이 하루 손실 한도 (손실로 끝난 매매 횟수, 0 = 한도 없음)
  MANUAL_MAX_LOSS: v => { const x = Math.trunc(Number(v)); if (!(x >= 0 && x <= 20)) throw new Error('MANUAL_MAX_LOSS 는 0~20'); return String(x); },
  // 웅덩이 손절폭 최소 (0 = 규칙 끔). 변수를 지우면 기본 1% 로 돌아가므로 끌 때는 0 으로 저장
  MANUAL_MIN_STOPW: v => { const x = Number(v); if (!(x >= 0 && x <= 0.05)) throw new Error('MANUAL_MIN_STOPW 는 0~0.05'); return String(x); },
  // GitHub 변수는 빈 값을 못 받는다 → 줄이 하나도 없으면 '#'(주석, 봇은 무시)로 저장
  MANUAL: v => String(v).replace(/\r/g, '').split('\n').map(s => s.trim()).filter(s => s && s !== '#').join('\n') || '#',
};
const SHOW = [...Object.keys(ALLOW), 'MANUAL_RSI', 'MANUAL_STOP_TIGHT', 'MANUAL_MIN_STOPW'];

function safeEq(a, b) {
  a = String(a || ''); b = String(b || '');
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

const GH = (path, opt = {}) => fetch(`https://api.github.com/repos/${OWNER}/${REPO}/contents/${path}`, {
  ...opt,
  headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'hunter-settings', ...(opt.headers || {}) },
});
async function getFile(path) {
  const r = await GH(path); if (!r.ok) throw new Error(`${path} 읽기 ${r.status}`);
  const j = await r.json();
  return { sha: j.sha, data: JSON.parse(Buffer.from(j.content, 'base64').toString('utf8')) };
}
async function putFile(path, data, sha, msg) {
  const r = await GH(path, { method: 'PUT', body: JSON.stringify({ message: msg, sha, content: Buffer.from(JSON.stringify(data, null, 1) + '\n').toString('base64') }) });
  if (!r.ok) throw new Error(`${path} 저장 ${r.status} ${(await r.text()).slice(0, 120)}`);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  // 웨이브 봇이 실행 중에 모드만 다시 읽는 용도 (PIN 없이 OFF/PAPER/LIVE 값만 돌려줌)
  if (req.method === 'GET' && req.query && req.query.wavemode) {
    try { const vv = await V.readAll(); return res.status(200).json({ ok: true, mode: String(vv.WAVE_MODE || 'OFF').toUpperCase() }); }
    catch (e) { return res.status(500).json({ ok: false }); }
  }
  const pin = (process.env.DASH_PIN || '').trim();
  if (!pin) return res.status(503).json({ ok: false, error: 'DASH_PIN 없음' });
  if (!safeEq(String(req.headers['x-pin'] || ''), pin)) return res.status(401).json({ ok: false, error: 'PIN 이 틀려요' });

  try {
    const vars = await V.readAll();
    if (req.method === 'POST') {
      const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const done = [];
      if (b.set && typeof b.set === 'object') {
        for (const [k, v] of Object.entries(b.set)) {
          if (!ALLOW[k]) throw new Error(`${k} 는 여기서 못 바꿔요`);
          const val = ALLOW[k](v);
          await V.write(k, val, k in vars); vars[k] = val; done.push(k);
        }
        // 웅덩이 줄을 저장하면 봇을 바로 한 번 깨운다 (바로 매수가 1분을 안 기다리게). 3초 뒤 연결만 끊고 봇은 계속 돈다
        if ('MANUAL' in b.set && (process.env.CRON_SECRET || '').trim().length >= 16) {
          const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 3000);
          try { await fetch(`https://${req.headers.host}/api/cron-manual?now=1`, { headers: { authorization: `Bearer ${(process.env.CRON_SECRET || '').trim()}` }, signal: ac.signal }); } catch { /* 끊은 것 */ }
          clearTimeout(t); done.push('봇 깨움');
        }
      }
      if (b.seed != null) {
        const s = Number(b.seed);
        if (!(s >= 1000 && s <= 1e8)) throw new Error('시드가 이상해요');
        const f = await getFile('state/config.json');
        const old = f.data.seed; f.data.seed = Math.round(s * 100) / 100;
        await putFile('state/config.json', f.data, f.sha, `seed ${old} → ${f.data.seed} (헌터 설정)`);
        done.push(`seed ${old}→${f.data.seed}`);
      }
      if (b.waveReset) {
        const f = await getFile('state/wave.json');
        Object.assign(f.data, { pos: 0, qty: 0, entry: null, entry_t: null });
        await putFile('state/wave.json', f.data, f.sha, '웨이브 보유 기록 비움 (헌터 설정)');
        done.push('waveReset');
      }
      return res.status(200).json({ ok: true, done });
    }
    let cfg = null, wave = null;
    try { cfg = (await getFile('state/config.json')).data; } catch (e) { cfg = { err: e.message }; }
    try { const w = (await getFile('state/wave.json')).data; wave = { pos: w.pos, sym: w.sym, qty: w.qty, entry: w.entry, day: w.day }; } catch (e) { wave = { err: e.message }; }
    const out = {}; for (const k of SHOW) out[k] = k in vars ? vars[k] : null;
    return res.status(200).json({ ok: true, vars: out, cfg, wave });
  } catch (e) {
    return res.status(400).json({ ok: false, error: String(e.message || e).slice(0, 200) });
  }
}
