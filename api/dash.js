// api/dash.js — 헌터 대시보드 데이터 (읽기 전용, 주문 안 냄)
//
// 한 번 부르면 계좌1·계좌2 잔고, 스나이퍼 장부·주문표, 웨이브·돌파·밤돌파·웅덩이 상태, MNQ 상태를 모아 준다.
// 인증: 요청 헤더 x-pin 이 Vercel 환경변수 DASH_PIN 과 같아야 한다 (없으면 503 — 저장소가 공개라서 잔고를 막는다).
// 토큰: 봇이 쓰는 캐시(MANUAL_TOKEN·BO_TOKEN)를 그대로 읽고, 만료됐을 때만 새로 받아 같은 칸에 넣는다 (봇과 공유).
import crypto from 'node:crypto';
import * as M from './_meritz.js';
import * as V from './_ghvars.js';
import { clock } from './_manual_core.js';

const OWNER = 'versuskorea';

function safeEq(a, b) {
  a = String(a || ''); b = String(b || '');
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

const keyOf = salt => crypto.createHash('sha256').update(salt + (process.env.CRON_SECRET || '')).digest();
function seal(obj, salt) {
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', keyOf(salt), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map(b => b.toString('base64')).join('.');
}
function open_(s, salt) {
  try {
    const [iv, tag, enc] = String(s).split('.').map(x => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', keyOf(salt), iv); d.setAuthTag(tag);
    return JSON.parse(Buffer.concat([d.update(enc), d.final()]).toString('utf8'));
  } catch { return null; }
}

// ── 한투 해외선물 실시간 현재가 (봇과 같은 CME 시세) ──
// Vercel 환경변수 KIS_APP_KEY·KIS_APP_SECRET 이 있을 때만 쓴다. 토큰은 KIS_TOKEN 칸에 암호화해 20시간 캐시.
// 없거나 실패하면 null → 야후 시세 그대로.
const KIS_BASE = 'https://openapi.koreainvestment.com:9443';
function mnqContract() {   // 봇 contract_info 와 같은 규칙: 만기 14일 이내면 다음 분기물
  const now = new Date(Date.now() - 5 * 3600e3);
  const tf = (y, m) => { const w = new Date(Date.UTC(y, m - 1, 1)).getUTCDay(); return new Date(Date.UTC(y, m - 1, 1 + ((5 - w + 7) % 7) + 14)); };
  for (const y of [now.getUTCFullYear(), now.getUTCFullYear() + 1]) for (const q of [3, 6, 9, 12]) {
    const e = tf(y, q); if (e < now) continue;
    if (Math.floor((e - now) / 864e5) > 14) return 'MNQ' + { 3: 'H', 6: 'M', 9: 'U', 12: 'Z' }[q] + String(y).slice(2);
  }
  return null;
}
async function kisPrice(vars, sym) {
  const key = process.env.KIS_APP_KEY, sec = process.env.KIS_APP_SECRET;
  if (!key || !sec || !sym) return null;
  let tok = vars.KIS_TOKEN ? open_(vars.KIS_TOKEN, 'kis-token:') : null;
  if (!tok || !(tok.exp > Date.now())) {
    const r = await fetch(KIS_BASE + '/oauth2/tokenP', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant_type: 'client_credentials', appkey: key, appsecret: sec }), signal: AbortSignal.timeout(5000) });
    const d = await r.json(); if (!d.access_token) return null;
    tok = { v: d.access_token, exp: Date.now() + 20 * 3600e3 };
    try { await V.write('KIS_TOKEN', seal(tok, 'kis-token:'), 'KIS_TOKEN' in vars); } catch { /* 무시 */ }
  }
  const u = KIS_BASE + '/uapi/overseas-futureoption/v1/quotations/inquire-price?' + new URLSearchParams({ SRS_CD: sym, EXCH_CD: 'CME' });
  const r = await fetch(u, { headers: { 'content-type': 'application/json; charset=utf-8', authorization: 'Bearer ' + tok.v, appkey: key, appsecret: sec, tr_id: 'HHDFC55010100' }, signal: AbortSignal.timeout(4000) });
  let d = await r.json(); if (Array.isArray(d)) d = d.find(x => x && typeof x === 'object') || {};
  if (d.rt_cd !== '0') return null;
  const norm = v => { const f = parseFloat(String(v ?? '').trim()); if (!(f > 0)) return null; for (const k of [1, 100, 10000]) { const x = f / k; if (x > 5000 && x < 200000) return x; } return null; };
  const blocks = [];
  for (const k of ['output2', 'output1', 'output']) { const o = d[k]; if (Array.isArray(o)) blocks.push(...o.filter(x => x && typeof x === 'object')); else if (o && typeof o === 'object') blocks.push(o); }
  let last = null, prev = null;
  for (const b of blocks) { for (const f of ['last', 'curr_pric', 'prpr', 'p_last', 'ovrs_nmix_prpr', 'stck_prpr', 'ovrs_prpr', 'trade_price']) { const v = norm(b[f]); if (v != null) { last = v; break; } } if (last != null) break; }
  for (const b of blocks) { const v = norm(b.prev_price); if (v != null) { prev = v; break; } }
  return last ? { last, prev, sym } : null;
}

// 계좌 하나 읽기. keyEnv/secEnv: 그 계좌 앱키 환경변수 이름, varName/salt: 토큰 캐시 칸과 암호 소금
async function account(vars, { keyEnv, secEnv, varName, salt, px }) {
  const k0 = process.env.MERITZ_APP_KEY, s0 = process.env.MERITZ_APP_SECRET;
  try {
    if (!process.env[keyEnv] || !process.env[secEnv]) return { err: `${keyEnv} 없음` };
    process.env.MERITZ_APP_KEY = process.env[keyEnv];
    process.env.MERITZ_APP_SECRET = process.env[secEnv];
    let tok = vars[varName] ? open_(vars[varName], salt) : null;
    const fresh = async () => {
      tok = await M.issueToken();
      try { await V.write(varName, seal(tok, salt), varName in vars); } catch { /* 무시 */ }
    };
    if (!tok || !(tok.exp > Date.now())) await fresh();
    const run = async () => {
      const [hold, cf] = await Promise.all([M.holdings(tok), M.cashAndFx(tok)]);   // 동시에 받기
      const r = { hold, cash: cf.cash, fx: cf.fx, fxKey: cf.fxKey, fxKeys: cf.fxKeys, keys: cf.keys };
      if (px) {   // 메리츠 실시간 시세 (주간거래·프리·애프터 포함) — 대시보드 위 시세용
        const ses = clock(new Date()).session; r.px = {};
        const list = [...new Set([...px, ...Object.keys(hold || {}).filter(s => hold[s] && hold[s].qty > 0)])];   // 12/24 TQQQ·SQQQ 등 보유 종목도 시세
        if (ses !== 'closed') await Promise.all(list.map(async s => { try { r.px[s] = await M.price(tok, s, ses); } catch (e) { if (e.code === 'TOKEN_DEAD') throw e; } }));
      }
      return r;
    };
    let r;
    const slow = e => e && (e.name === 'AbortError' || /aborted/i.test(String(e.message)));
    try { r = await run(); } catch (e) {
      if (e.code === 'TOKEN_DEAD') { await fresh(); r = await run(); }
      else if (slow(e)) r = await run();   // 메리츠가 9초 안에 답을 안 주면 한 번 더
      else throw e;
    }
    return r;
  } catch (e) {
    if (e && (e.name === 'AbortError' || /aborted/i.test(String(e.message)))) return { err: '메리츠 응답이 늦어요 (잠시 뒤 새로고침)' };
    return { err: String(e.message || e).slice(0, 160) };
  } finally {
    process.env.MERITZ_APP_KEY = k0; process.env.MERITZ_APP_SECRET = s0;
  }
}

const YC = new Map();   // 야후 시세 10초 캐시 (연달아 새로고침해도 다시 안 받음)
async function yq(sym) {
  const hit = YC.get(sym);
  if (hit && Date.now() - hit.t < 10000) return hit.v;
  const v = await yq0(sym); if (v) YC.set(sym, { t: Date.now(), v }); return v;
}
async function yq0(sym) {
  try {
    const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${sym}?range=1d&interval=1m&includePrePost=true`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const j = await r.json(); const res = j.chart.result[0]; const m = res.meta;
    const cl = (res.indicators.quote[0].close || []).filter(x => x != null);
    return { last: cl.length ? cl[cl.length - 1] : m.regularMarketPrice, reg: m.regularMarketPrice, prev: m.chartPreviousClose ?? m.previousClose };
  } catch { return null; }
}

// 비공개 sniper-bot 저장소 state/*.json (GH_TOKEN 으로 읽기)
async function sniperFile(name) {
  try {
    const r = await fetch(`https://api.github.com/repos/${OWNER}/sniper-bot/contents/state/${name}`, {
      headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github.raw+json', 'User-Agent': 'hunter-dash' },
    });
    if (!r.ok) return { err: `sniper-bot ${name} ${r.status}` };
    return await r.json();
  } catch (e) { return { err: String(e.message || e).slice(0, 120) }; }
}

async function pubJson(path) {
  try {
    const r = await fetch(`https://raw.githubusercontent.com/${OWNER}/hunter-v10/main/${path}`, { cache: 'no-store' });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

const pj = s => { try { return JSON.parse(s || 'null'); } catch { return null; } };

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const pin = (process.env.DASH_PIN || '').trim();
  if (!pin) return res.status(503).json({ ok: false, error: 'DASH_PIN 이 아직 없어요 (Vercel 환경변수)' });
  if (!safeEq(String(req.headers['x-pin'] || ''), pin)) return res.status(401).json({ ok: false, error: 'PIN 이 틀려요' });

  const lite = !!(req.query && req.query.chart);   // 차트 화면: 계좌 조회 생략 (빠르게)
  let vars = {};
  try { vars = await V.readAll(); } catch (e) { vars = { _err: String(e.message || e) }; }

  // 12/29 손 주문 상태만 가볍게 (대시보드·차트가 체결 직후 몇 초 안에 반영하려고 자주 부름)
  if (req.query && req.query.man) {
    const ms = pj(vars.MANUAL_STATE) || {};
    return res.status(200).json({ ok: true, manual: { lines: String(vars.MANUAL || '').split('\n').map(x => x.trim()).filter(x => x && x !== '#'), rules: ms.rules || null, raw: { rules: ms.rules || {}, trades: (ms.trades || []).slice(-20), buys: (ms.buys || []).slice(-20) } } });
  }

  // 시세·파일·계좌를 한꺼번에 받는다 (계좌 둘은 앱키를 바꿔 끼우므로 서로는 차례로)
  const accts = lite ? Promise.resolve([null, null]) : (async () => {
    const a1 = await account(vars, { keyEnv: 'MERITZ_APP_KEY', secEnv: 'MERITZ_APP_SECRET', varName: 'MANUAL_TOKEN', salt: 'manual-token:', px: ['SOXL', 'SOXS', 'QQQ'] });
    const a2 = await account(vars, { keyEnv: 'MERITZ2_APP_KEY', secEnv: 'MERITZ2_APP_SECRET', varName: 'BO_TOKEN', salt: 'bo-token:' });
    return [a1, a2];
  })();
  const [q, plan, wave, cfg, mnq, mnqi, [acct1, acct2]] = await Promise.all([
    lite ? [null, null, null, null, null, null, null] : Promise.all(['SOXL', 'SOXS', 'QQQ', 'KRW=X', 'MNQ=F', 'CL=F', '^TNX'].map(yq)),
    sniperFile('plan.json'), sniperFile('wave.json'), sniperFile('config.json'),
    pubJson('mnq_state.json'), pubJson('mnq_intra_state.json'),
    accts,
  ]);

  // MNQ: 봇이 실제 거래하는 월물로 (야후 MNQ=F 는 근월물이라 롤 전후 값이 다름)
  if (!lite && mnq && mnq.contract) { const y = await yq(`${mnq.contract}.CME`); if (y && y.last > 0) q[4] = y; }
  // 한투 실시간이 되면 그것으로 덮는다 (전일 종가는 야후 값 유지)
  if (!lite) { try { const k = await kisPrice(vars, (mnq && mnq.contract) || mnqContract()); if (k) q[4] = { ...(q[4] || {}), last: k.last, reg: k.last, prev: (q[4] && q[4].prev) || k.prev, src: 'kis', sym: k.sym }; } catch { /* 야후 그대로 */ } }

  // 환율: 메리츠 계좌가 주는 환율이 있으면 그것으로 (야후 KRW=X 는 국내 장 기준과 어긋남)
  if (!lite) { const mf = (acct1 && acct1.fx) || (acct2 && acct2.fx); if (mf > 0) q[3] = { ...(q[3] || {}), last: mf, reg: mf, src: 'mz' }; }

  // 위 시세: 메리츠 실시간으로 덮고, 등락률 기준 = 정규장 중엔 전일 종가 · 그 밖(프리·애프터·주간거래)엔 최근 정규장 종가
  if (!lite) {
    const ses = clock(new Date()).session;
    ['SOXL', 'SOXS', 'QQQ'].forEach((s, i) => {
      const y = q[i]; if (!y) return;
      const mp = acct1 && acct1.px && acct1.px[s];
      if (mp > 0) { y.last = mp; y.src = 'mz'; }
      else if (ses !== 'regular' && ses !== 'closed') y.stale = true;   // 주간·프리·애프터에 메리츠 시세를 못 받으면 야후 값은 낡은 값
      if (ses !== 'regular' && y.reg > 0) y.prev = y.reg;
    });
  }

  // 웅덩이(조건주문) — 줄과 줄별 상태
  const mstate = pj(vars.MANUAL_STATE) || {};
  const manual = {
    lines: String(vars.MANUAL || '').split('\n').map(s => s.trim()).filter(s => s && s !== '#'),
    rules: mstate.rules || mstate.R || null,
    raw: mstate,
    halt: mstate.halt === clock(new Date()).tradeDate,   // 오늘 손실 한도로 새 매수 중지
  };

  // 웨이브 기록: 대시보드는 최근 30건, 차트(full)는 전부 (레이스·활동 피드용)
  const full = !!(req.query && req.query.full);
  if (wave && Array.isArray(wave.trades) && !full) wave.trades = wave.trades.slice(-30);

  // 하루 한 번 자산 기록 (HUNTER_DAILY) — 수익 레이스용. 대시보드를 연 날만 쌓인다.
  let daily = pj(vars.HUNTER_DAILY) || {};
  try {
    if (!lite && acct1 && !acct1.err && q[3]) {
      const key = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
      if (!daily[key]) {
        const pxOf = s => (s === 'SOXL' ? q[0] : s === 'SOXS' ? q[1] : null);
        const val = a => (a && !a.err) ? (a.cash || 0) + Object.entries(a.hold || {}).reduce((t, [s, h]) => t + (h.qty || 0) * ((pxOf(s) && pxOf(s).last) || h.avg || 0), 0) : null;
        const cf = (mnq && mnq.cfg) || {}, mp = (q[4] && q[4].last) || (mnq && mnq.quote && mnq.quote.px) || 0;
        const unr = ((mnq && mnq.positions) || []).reduce((t, p) => t + (mp - p.entry) * 2 * (+p.qty || 1) * q[3].last, 0);   // 실시간 환율
        daily[key] = {
          sn: plan && plan.ledger_E ? Math.round(plan.ledger_E) : null,
          sd: cfg && cfg.seed ? Math.round(+cfg.seed) : null,   // 그날 스나이퍼 시드 (레이스: 장부 − 시드)
          a1: Math.round(val(acct1) || 0), a2: Math.round(val(acct2) || 0),
          mnq: mnq ? Math.round((+cf.paid || 0) * 1e4 + (+mnq.realized || 0) + (+(mnqi && mnqi.realized) || 0) + unr) : null,
          fx: Math.round(q[3].last),
        };
        const ks = Object.keys(daily).sort().slice(-400); daily = Object.fromEntries(ks.map(k => [k, daily[k]]));
        await V.write('HUNTER_DAILY', JSON.stringify(daily), 'HUNTER_DAILY' in vars);
      }
    }
  } catch { /* 기록 실패는 무시 */ }
  if (wave && wave.hist) {
    if (req.query && req.query.full) { const ks = Object.keys(wave.hist).sort().slice(-20); wave.hist = Object.fromEntries(ks.map(k => [k, wave.hist[k]])); }
    else delete wave.hist;
  }

  res.status(200).json({
    ok: true, at: new Date().toISOString(),
    px: { SOXL: q[0], SOXS: q[1], QQQ: q[2], MNQ: q[4], OIL: q[5], TNX: q[6], FX: q[3] }, fx: q[3] ? q[3].last : null,
    acct1, acct2,
    extraShares: Number(vars.EXTRA_SHARES || 0),
    sniper: { plan, cfg },
    wave,
    bo: { mode: vars.BO_MODE || 'PAPER', state: pj(vars.BO_STATE) },
    night: { mode: vars.NIGHT_MODE || 'OFF', state: pj(vars.NIGHT_STATE) },
    manual,
    mnq: mnq ? { ...mnq, hist: undefined, history: (mnq.history || []).slice(full ? -200 : -10) } : null,
    daily,
    mnqIntra: mnqi ? { ...mnqi, hist: undefined, history: undefined } : null,
  });
}
