// api/antvt.js — 앤트로픽 2배 변동성 맞추기 (가상 운용)
//
// 규칙 (엔비디아 2배 백테스트 ⑥번을 앤트로픽에 옮김)
//   1) 앤트로픽(ANT) 현재가가 이동평균 아래면 비중 0 (전량 정리).
//      이동평균은 ANTVT_MA일(기본 200). 데이터가 모자라면 50일 → 20일 순으로 짧은 선을 쓴다.
//   2) 최근 20거래일 변동성(연환산)으로 비중 = 목표 ÷ 변동성, 최대 100%. 목표 ANTVT_TARGET (기본 0.6).
//      2배 상품(ANTVT_SYM, 기본 ANTO) 일봉이 21개 이상이면 그걸로, 아니면 ANT 수익률 × 2 로 계산.
//   3) 지금 비중과 ANTVT_BAND(기본 0.10) 넘게 차이 나거나 비중 0 이 되면 그날 15:50 ET 가격으로 맞춘다.
//
// 실행: Vercel Cron (19:50, 20:50 UTC 평일) → 미국 시간 15:40~17:00 사이 첫 실행만 매매.
// 조회: GET + x-pin 헤더 → 상태와 오늘 신호 (매매 안 함).
// GitHub Variables (sniper-bot 저장소)
//   ANTVT_MODE   OFF | PAPER (기본 PAPER) — 실제 주문 기능은 없음
//   ANTVT_SEED   가상 시작 금액 달러 (기본 100000)
//   ANTVT_STATE  봇 상태 (건드리지 않기)
import * as V from './_ghvars.js';
import { pushAll } from './_push.js';

const num = (v, d) => (v === undefined || v === '' || isNaN(Number(v)) ? d : Number(v));
const f2 = n => Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });

function safeEq(a, b) {
  a = String(a || ''); b = String(b || '');
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
async function tg(text) {
  try { await pushAll(text); } catch { /* 무시 */ }
  const t = process.env.TG_TOKEN, c = process.env.TG_CHAT;
  if (!t || !c) return;
  try {
    await fetch(`https://api.telegram.org/bot${t}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: c, text: text.slice(0, 3900) }),
    });
  } catch { /* 무시 */ }
}

const ETF = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
function etNow(d = new Date()) {
  const o = {}; for (const p of ETF.formatToParts(d)) o[p.type] = p.value;
  return { date: `${o.year}-${o.month}-${o.day}`, min: (Number(o.hour) % 24) * 60 + Number(o.minute) };
}
async function daily(sym) {
  const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36' };
  let last = '';
  for (const host of ['query1', 'query2']) {
    try {
      const r = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=2y`, { headers: UA });
      if (r.status !== 200) { last = `HTTP${r.status}`; continue; }
      const j = await r.json(), res = j?.chart?.result?.[0];
      if (!res?.timestamp) { last = '데이터 없음'; continue; }
      const q = res.indicators.quote[0], out = [];
      res.timestamp.forEach((t, i) => { const c = q.close[i]; if (c > 0) out.push({ date: etNow(new Date(t * 1000)).date, c }); });
      const px = res.meta?.regularMarketPrice;
      if (px > 0 && out.length) out[out.length - 1].c = px;          // 장중이면 마지막 봉 = 현재가
      const m = new Map(out.map(b => [b.date, b]));                  // 같은 날짜 중복 제거
      return [...m.values()];
    } catch (e) { last = e.message; }
  }
  throw new Error(`야후 ${sym} 실패: ${last}`);
}

function annVol(rets) { const n = rets.length; return n ? Math.sqrt(rets.reduce((a, r) => a + r * r, 0) / n) * Math.sqrt(252) : NaN; }

export async function signal(vars) {
  const sym = String(vars.ANTVT_SYM || 'ANTO').trim().toUpperCase();
  const target = num(vars.ANTVT_TARGET, 0.6), maWant = num(vars.ANTVT_MA, 200);
  const [ant, lev] = await Promise.all([daily('ANT'), daily(sym)]);
  const C = ant.map(b => b.c), px = C[C.length - 1];
  const maN = [maWant, 50, 20].find(n => C.length >= n) || 0;
  const ma = maN ? C.slice(-maN).reduce((a, b) => a + b, 0) / maN : null;
  const L = lev.map(b => b.c);
  let rets, volSrc;
  if (L.length >= 21) { rets = L.slice(-21).map((c, i, a) => (i ? c / a[i - 1] - 1 : null)).slice(1); volSrc = sym; }
  else { rets = C.slice(-21).map((c, i, a) => (i ? 2 * (c / a[i - 1] - 1) : null)).slice(1); volSrc = 'ANT×2'; }
  const vol = annVol(rets);
  const up = ma == null ? true : px > ma;
  const w = up && vol > 0 ? Math.min(1, target / vol) : 0;
  return { sym, date: ant[ant.length - 1].date, ant: px, ma, maN, up, vol, volSrc, target, w, levPx: L[L.length - 1], levDate: lev[lev.length - 1].date, nAnt: C.length };
}

export async function runOnce(vars, saveVar, now = new Date()) {
  const mode = String(vars.ANTVT_MODE || 'PAPER').trim().toUpperCase();
  if (mode === 'OFF') return { skip: 'OFF' };
  const et = etNow(now);
  let st = {};
  try { st = JSON.parse(vars.ANTVT_STATE || '{}'); } catch { st = {}; }
  if (!st.cash && !st.qty) { st = { seed: num(vars.ANTVT_SEED, 100000), cash: num(vars.ANTVT_SEED, 100000), qty: 0, start: et.date, trades: [], hist: [] }; }
  if (!(et.min >= 15 * 60 + 40 && et.min <= 17 * 60)) return { skip: `시간 아님 (${et.date} ${Math.floor(et.min / 60)}:${String(et.min % 60).padStart(2, '0')} ET)` };
  if (st.last === et.date) return { skip: '오늘 이미 함' };
  const s = await signal(vars);
  if (s.date !== et.date || s.levDate !== et.date) return { skip: `오늘 시세 없음 (휴장?) ANT ${s.date} / ${s.sym} ${s.levDate}` };
  const p = s.levPx, eq = st.cash + st.qty * p, cur = eq > 0 ? st.qty * p / eq : 0;
  const band = num(vars.ANTVT_BAND, 0.10);
  let msg = null;
  if ((s.w === 0 && st.qty > 0) || Math.abs(s.w - cur) > band) {
    const want = Math.floor(eq * s.w / p), dq = want - st.qty;
    if (dq !== 0) {
      st.cash -= dq * p; st.qty = want;
      st.trades.push({ d: et.date, side: dq > 0 ? 'BUY' : 'SELL', q: Math.abs(dq), p, w: +s.w.toFixed(3) });
      st.trades = st.trades.slice(-100);
      msg = `🧪 앤트로픽 변동성 [${mode}] ${dq > 0 ? '매수' : '매도'} ${s.sym} ${Math.abs(dq)}주 @${f2(p)}\n`
        + `비중 ${(cur * 100).toFixed(0)}% → ${(s.w * 100).toFixed(0)}% · 변동성 ${(s.vol * 100).toFixed(0)}% · ANT ${f2(s.ant)} ${s.up ? '>' : '<'} ${s.maN}일선 ${s.ma ? f2(s.ma) : '-'}`;
    }
  }
  const eq2 = st.cash + st.qty * p;
  st.hist.push({ d: et.date, eq: Math.round(eq2 * 100) / 100, w: +(st.qty * p / eq2).toFixed(3), p });
  st.hist = st.hist.slice(-400);
  st.last = et.date;
  await saveVar('ANTVT_STATE', JSON.stringify(st));
  if (msg) await tg(msg + `\n가상 자산 $${f2(eq2)} (${((eq2 / st.seed - 1) * 100).toFixed(1)}%)`);
  return { ok: true, traded: !!msg, eq: eq2, s };
}

export const config = { maxDuration: 30 };

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const secret = (process.env.CRON_SECRET || '').trim();
  const isCron = secret.length >= 16 && safeEq(String(req.headers['authorization'] || ''), `Bearer ${secret}`);
  const pin = (process.env.DASH_PIN || '').trim();
  const isUser = pin && safeEq(String(req.headers['x-pin'] || ''), pin);
  if (!isCron && !isUser) return res.status(401).json({ ok: false, error: 'unauthorized' });
  let vars;
  try { vars = await V.readAll(); } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  try {
    if (isCron) {
      const saveVar = (n, v) => V.write(n, v, n in vars).then(() => { vars[n] = String(v); });
      return res.status(200).json(await runOnce(vars, saveVar));
    }
    let st = {}; try { st = JSON.parse(vars.ANTVT_STATE || '{}'); } catch { st = {}; }
    const s = await signal(vars);
    return res.status(200).json({ ok: true, mode: String(vars.ANTVT_MODE || 'PAPER').toUpperCase(), seed: num(vars.ANTVT_SEED, 100000), band: num(vars.ANTVT_BAND, 0.10), state: st, signal: s });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
}
