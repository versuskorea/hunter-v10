// api/antvt.js — 앤트로픽 2배 변동성 맞추기 (가상 운용)
//
// 규칙 (엔비디아 2배 백테스트 ⑥번을 앤트로픽에 옮김)
//   1) 앤트로픽(ANT) 현재가가 이동평균 아래면 비중 0 (전량 정리).
//      이동평균은 ANTVT_MA일(기본 200). 데이터가 모자라면 50일 → 20일 순으로 짧은 선을 쓴다.
//   2) 최근 20거래일 변동성(연환산)으로 비중 = 목표 ÷ 변동성, 최대 100%. 목표 ANTVT_TARGET (기본 0.6).
//      변동성은 본주(ANT) 일간 수익률 × 2 로 계산 (2배 상품 일봉은 액면병합 때 야후 값이 튈 수 있어서).
//   3) 지금 비중과 ANTVT_BAND(기본 0.10) 넘게 차이 나거나 비중 0 이 되면 그날 15:40 ET 가격으로 맞춘다.
//
// 실행: Vercel Cron (19:40, 20:40 UTC 평일) → 미국 시간 15:35~17:00 사이 첫 실행만 매매 (LIVE 는 15:48 까지만).
// 조회: GET + x-pin 헤더 → 상태와 오늘 신호 (매매 안 함).
// GitHub Variables
//   ANTVT_MODE   OFF | PAPER (기본) | LIVE — LIVE 면 ANTVT_LIVE_BOOKS(기본 basket,dca) 장부를 계좌2(메리츠)에 LOC 로 실제 주문. 자세한 건 _antlive.js
//   ANTVT_SLIP   LIVE LOC 지정가 여유폭 (기본 0.02)
//   ANTVT_SEED   가상 시작 금액 달러 (기본 100000)
//   ANTVT_STATE  봇 상태 (건드리지 않기) — 장부 두 개: lump(거치식), dca(적립식)
// 입금: POST {action:'deposit', book:'dca', amt} + x-pin → 그날 15:40 판단 때 비중에 맞춰 바로 투입.
//       POST {action:'undo', book} → 마지막 입금 취소 (그 뒤 매매가 없을 때만).
import * as V from './_ghvars.js';
import { pushAll } from './_push.js';
import { liveBooks, loadLive, liveBroker, reconcile, placeOrders } from './_antlive.js';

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

export async function signalFor(und, sym, target, maWant) {
  const [ub, lev] = await Promise.all([daily(und), daily(sym)]);
  const C = ub.map(b => b.c), px = C[C.length - 1];
  const maN = [maWant, 50, 20].find(n => C.length >= n) || 0;
  const ma = maN ? C.slice(-maN).reduce((a, b) => a + b, 0) / maN : null;
  const L = lev.map(b => b.c);
  // 변동성은 본주 수익률 × 2 로 계산 (2배 상품 일봉은 액면병합 때문에 야후 값이 튀는 경우가 있음)
  const rets = C.slice(-21).map((c, i, a) => (i ? 2 * (c / a[i - 1] - 1) : null)).slice(1), volSrc = und + '×2';
  const vol = annVol(rets);
  const up = ma == null ? true : px > ma;
  const w = up && vol > 0 ? Math.min(1, target / vol) : 0;
  return { und, sym, date: ub[ub.length - 1].date, ant: px, ma, maN, up, vol, volSrc, target, w, levPx: L[L.length - 1], levDate: lev[lev.length - 1].date, nAnt: C.length };
}
export function signal(vars) {
  return signalFor('ANT', String(vars.ANTVT_SYM || 'ANTO').trim().toUpperCase(), num(vars.ANTVT_TARGET, 0.6), num(vars.ANTVT_MA, 200));
}

// ── 바구니: 미래 성장 2배 여러 종목을 같은 비율로 나눠 종목마다 변동성 맞추기 ──
// BASKET_LIST "ANT:ANTO,SPCX:SPCH,NVDA:NVDL,TSM:TSMX,PLTR:PTIR" (본주:2배 상품) · 적립식: 0원에서 시작, 입금을 칸마다 똑같이 나눔 · 분기 첫 판단일에 칸별 금액을 같게 다시 나눔
export function basketList(vars) {
  return String(vars.BASKET_LIST || 'ANT:ANTO,SPCX:SPCH,NVDA:NVDL,TSM:TSMX,PLTR:PTIR').split(',').map(x => x.trim().toUpperCase().split(':')).filter(x => x[0] && x[1]);
}
export function emptyBasket(list, today) {
  const b = { slots: {}, deps: [], trades: [], hist: [], rebal: null, start: today };
  for (const [u, l] of list) b.slots[u] = { sym: l, cash: 0, qty: 0, force: false };
  return b;
}
export function loadBasket(vars, today) {
  let b = {};
  try { b = JSON.parse(vars.BASKET_STATE || '{}'); } catch { b = {}; }
  const list = basketList(vars);
  if (!b.slots) b = emptyBasket(list, today);
  for (const [u, s] of Object.entries(b.slots)) if (!list.some(x => x[0] === u) && !s.qty && Math.abs(s.cash) < 0.01) delete b.slots[u];   // 목록에서 빠진 빈 칸 정리
  for (const [u, l] of list) if (!b.slots[u]) b.slots[u] = { sym: l, cash: 0, qty: 0, force: false };
  b.trades ||= []; b.hist ||= []; b.deps ||= [];
  return b;
}
export async function basketSignals(vars, b) {
  const target = num(vars.ANTVT_TARGET, 0.6);
  const ent = Object.entries(b.slots);
  const sig = await Promise.all(ent.map(([u, s]) => signalFor(u, s.sym, target, 200).catch(e => ({ err: e.message }))));
  return Object.fromEntries(ent.map(([u], i) => [u, sig[i]]));
}
export function planBasket(b, sigs, band) {
  const out = {}; let tot = 0;
  for (const [u, s] of Object.entries(b.slots)) {
    const g = sigs[u];
    if (!g || g.err) { out[u] = { err: g ? g.err : '신호 없음', eq: s.cash }; tot += s.cash; continue; }
    out[u] = planBook({ ...s, deps: [] }, g, band); tot += out[u].eq;
  }
  return { slots: out, eq: tot, inv: b.deps.reduce((a, x) => a + x.amt, 0) };
}

const BOOKS = { lump: '거치식', dca: '적립식' };

export function loadState(vars, today) {
  let st = {};
  try { st = JSON.parse(vars.ANTVT_STATE || '{}'); } catch { st = {}; }
  if (!st.books) {                      // 예전 한 장부 형식 → 거치식으로 옮김
    const old = st; st = { books: {}, last: old.last };
    if (old.cash != null || old.qty != null) st.books.lump = { ...old, deps: [{ d: old.start || today, amt: old.seed || 0 }] };
  }
  const seed = num(vars.ANTVT_SEED, 100000);
  if (!st.books.lump) st.books.lump = { seed, cash: seed, qty: 0, trades: [], hist: [], deps: [{ d: today, amt: seed }] };
  if (!st.books.dca) st.books.dca = { seed: 0, cash: 0, qty: 0, trades: [], hist: [], deps: [] };
  for (const b of Object.values(st.books)) { b.trades ||= []; b.hist ||= []; b.deps ||= []; }
  return st;
}

export function planBook(b, s, band) {
  const p = s.levPx, eq = b.cash + b.qty * p, cur = eq > 0 ? b.qty * p / eq : 0;
  const inv = b.deps.reduce((a, x) => a + x.amt, 0);
  let dq = 0, why = '';
  if (eq <= 0) why = '돈 없음';
  else if ((s.w === 0 && b.qty > 0) || Math.abs(s.w - cur) > band || b.force) {
    dq = Math.floor(eq * s.w / p) - b.qty;
    why = b.force ? '입금 반영' : s.w === 0 ? '추세 아래 → 전량 정리' : `비중 차이 ${((s.w - cur) * 100).toFixed(0)}%p`;
  } else why = `차이 ${((s.w - cur) * 100).toFixed(0)}%p (±${(band * 100).toFixed(0)}%p 안) → 그대로`;
  return { eq, cur, inv, dq, why, p };
}

export async function runOnce(vars, saveVar, now = new Date()) {
  const mode = String(vars.ANTVT_MODE || 'PAPER').trim().toUpperCase();
  if (mode === 'OFF') return { skip: 'OFF' };
  const et = etNow(now);
  if (!(et.min >= 15 * 60 + 35 && et.min <= 17 * 60)) return { skip: `시간 아님 (${et.date} ${Math.floor(et.min / 60)}:${String(et.min % 60).padStart(2, '0')} ET)` };
  const st = loadState(vars, et.date);
  if (st.last === et.date) return { skip: '오늘 이미 함' };
  const lb = liveBooks(vars);
  if (lb.length && et.min > 15 * 60 + 48) {
    await tg(`⚠️ 앤트로픽·바구니 LIVE: 판단 시간이 늦어서(${Math.floor(et.min / 60)}:${String(et.min % 60).padStart(2, '0')} ET) LOC 마감에 못 대요 → 오늘은 쉼`);
    st.last = et.date; await saveVar('ANTVT_STATE', JSON.stringify(st));
    return { skip: 'LOC 시간 지남' };
  }
  const s = await signal(vars);
  if (s.date !== et.date || s.levDate !== et.date) return { skip: `오늘 시세 없음 (휴장?) ANT ${s.date} / ${s.sym} ${s.levDate}` };
  const band = num(vars.ANTVT_BAND, 0.10), msgs = [], q = `${et.date.slice(0, 4)}Q${Math.floor((+et.date.slice(5, 7) - 1) / 3) + 1}`;
  const bk = loadBasket(vars, et.date);
  let sigs = {};
  try { sigs = await basketSignals(vars, bk); } catch (e) { msgs.push('바구니 신호 오류: ' + e.message); }

  // LIVE: 계좌2 확인 → 지난 주문 체결 반영
  let L = null, broker = null, hold = {}, cash = 0;
  if (lb.length) {
    L = loadLive(vars);
    try {
      broker = liveBroker(vars, saveVar);
      hold = await broker.holdings(); cash = await broker.cash();
      const closes = {};
      await reconcile({ L, lb, st, bk, hold, msgs, closeOf: async (sym, d) => {
        closes[sym] ||= await daily(sym);
        const b = closes[sym].find(x => x.date === d); return b ? b.c : null;
      } });
    } catch (e) {
      msgs.push('⚠️ 계좌2 연결 실패 → 오늘은 가상으로만 기록: ' + e.message.slice(0, 150));
      broker = null;
    }
  }
  const allocs = [];   // LIVE 장부 매매 {bk, sym, dq, p}

  // 앤트로픽 장부 (거치식·적립식)
  for (const [k, b] of Object.entries(st.books)) {
    const pl = planBook(b, s, band), p = pl.p;
    if (pl.dq !== 0) {
      b.cash -= pl.dq * p; b.qty += pl.dq;
      b.trades.push({ d: et.date, side: pl.dq > 0 ? 'BUY' : 'SELL', q: Math.abs(pl.dq), p, w: +s.w.toFixed(3), why: pl.why });
      b.trades = b.trades.slice(-200);
      msgs.push(`${BOOKS[k] || k} ${pl.dq > 0 ? '매수' : '매도'} ${Math.abs(pl.dq)}주 @${f2(p)} (${pl.why})`);
      if (k === 'dca' && lb.includes('dca')) allocs.push({ bk: 'dca', sym: s.sym, dq: pl.dq, p });
    }
    if (k === 'dca') b.sym = s.sym;
    b.force = false;
  }

  // 바구니
  try {
    if (bk.rebal && bk.rebal !== q) {                 // 분기 첫 판단일: 칸별 금액을 같게
      const pl0 = planBasket(bk, sigs, band), n = Object.keys(bk.slots).length;
      for (const [u, x] of Object.entries(bk.slots)) { const g = sigs[u]; if (!g || g.err) continue; x.cash = pl0.eq / n - x.qty * g.levPx; x.force = true; }
      msgs.push(`바구니 분기 리밸런싱 (${q})`);
    }
    bk.rebal = q;
    for (const [u, x] of Object.entries(bk.slots)) {
      const g = sigs[u]; if (!g || g.err || g.levDate !== et.date) continue;
      const pl = planBook({ ...x, deps: [] }, g, band);
      if (pl.dq !== 0) {
        x.cash -= pl.dq * g.levPx; x.qty += pl.dq;
        bk.trades.push({ d: et.date, u, sym: x.sym, side: pl.dq > 0 ? 'BUY' : 'SELL', q: Math.abs(pl.dq), p: g.levPx, w: +g.w.toFixed(3), why: pl.why });
        msgs.push(`바구니 ${x.sym} ${pl.dq > 0 ? '매수' : '매도'} ${Math.abs(pl.dq)}주 @${f2(g.levPx)} (${pl.why})`);
        if (lb.includes('basket')) allocs.push({ bk: 'basket:' + u, sym: x.sym, dq: pl.dq, p: g.levPx });
      }
      x.force = false;
    }
    bk.trades = bk.trades.slice(-300); bk.pending = false;
  } catch (e) { msgs.push('바구니 오류: ' + e.message); }

  // LIVE: 실제 주문 (계좌2 연결이 안 되면 장부 매매를 되돌려 계좌와 어긋나지 않게)
  if (lb.length) {
    if (broker) {
      const pxOf = sym => (sym === s.sym ? s.levPx : (Object.values(sigs).find(g => g && g.sym === sym) || {}).levPx);
      await placeOrders({ L, date: et.date, allocs, pxOf, broker, hold, cash, st, bk, slip: num(vars.ANTVT_SLIP, 0.02), msgs });
    } else {
      L.orders = []; L.date = et.date;
      for (const a of allocs) {
        const x = a.bk === 'dca' ? st.books.dca : bk.slots[a.bk.slice(7)];
        x.qty -= a.dq; x.cash += a.dq * a.p;
        const list = a.bk === 'dca' ? x.trades : bk.trades;
        for (let i = list.length - 1; i >= 0; i--) if (list[i].d === et.date && (a.bk === 'dca' || list[i].u === a.bk.slice(7))) { list.splice(i, 1); break; }
      }
      if (allocs.length) msgs.push('↩️ 계좌2 주문을 못 내서 LIVE 장부 매매를 되돌렸어요');
    }
    L.log = [{ d: et.date, msgs: msgs.filter(m => /계좌2/.test(m)) }, ...L.log].slice(0, 30);
    await saveVar('ANTVT_LIVE_STATE', JSON.stringify(L));
  }

  // 기록
  for (const [k, b] of Object.entries(st.books)) {
    const eq = b.cash + b.qty * s.levPx;
    if (eq > 0 || b.qty) {
      b.start ||= et.date;
      b.hist.push({ d: et.date, eq: Math.round(eq * 100) / 100, inv: b.deps.reduce((a, x) => a + x.amt, 0), w: +(eq > 0 ? b.qty * s.levPx / eq : 0).toFixed(3) });
      b.hist = b.hist.slice(-500);
    }
  }
  st.last = et.date;
  await saveVar('ANTVT_STATE', JSON.stringify(st));
  const pb = planBasket(bk, sigs, band);
  if (pb.inv > 0 || pb.eq > 0) { bk.hist.push({ d: et.date, eq: Math.round(pb.eq * 100) / 100, inv: pb.inv }); bk.hist = bk.hist.slice(-500); }
  await saveVar('BASKET_STATE', JSON.stringify(bk));

  if (msgs.length) {
    const sum = Object.entries(st.books).map(([k, b]) => {
      const eq = b.cash + b.qty * s.levPx, inv = b.deps.reduce((a, x) => a + x.amt, 0);
      return `${BOOKS[k] || k} $${f2(eq)}${inv > 0 ? ` (${((eq / inv - 1) * 100).toFixed(1)}%)` : ''}`;
    }).join(' · ') + ` · 바구니 $${f2(pb.eq)}`;
    await tg(`🧪 앤트로픽·바구니 [${lb.length ? 'LIVE ' + lb.join('+') : mode}]\n${msgs.join('\n')}\n앤트로픽 목표 ${(s.w * 100).toFixed(0)}% · 변동성 ${(s.vol * 100).toFixed(0)}% · ANT ${s.up ? '>' : '<'} ${s.maN}일선\n${sum}`);
  }
  return { ok: true, msgs };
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
  const saveVar = (n, v) => V.write(n, v, n in vars).then(() => { vars[n] = String(v); });
  try {
    if (isCron) return res.status(200).json(await runOnce(vars, saveVar));
    const today = etNow().date;
    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      if (body.book === 'basket') {
        const bk = loadBasket(vars, today), n = Object.keys(bk.slots).length;
        if (body.action === 'deposit') {
          const amt = Math.round(Number(body.amt) * 100) / 100;
          if (!(amt > 0 && amt <= 10000000)) return res.status(400).json({ ok: false, error: '금액이 이상해요' });
          for (const s of Object.values(bk.slots)) { s.cash += amt / n; s.force = true; }
          bk.deps.push({ d: today, amt }); bk.pending = true;
        } else if (body.action === 'undo') {
          const dp = bk.deps[bk.deps.length - 1];
          if (!dp || !bk.pending) return res.status(400).json({ ok: false, error: '취소할 입금이 없거나 이미 매매에 반영됐어요' });
          for (const s of Object.values(bk.slots)) s.cash -= dp.amt / n;
          bk.deps.pop(); bk.pending = false;
        } else if (body.action === 'reset') {
          if (liveBooks(vars).includes('basket') && Object.values(bk.slots).some(x => x.qty > 0)) return res.status(400).json({ ok: false, error: '계좌2에 실제로 들고 있어서 리셋 못 해요. 먼저 다 팔아 주세요' });
          await saveVar('BASKET_STATE', JSON.stringify(emptyBasket(basketList(vars), today)));
          return res.status(200).json({ ok: true });
        } else return res.status(400).json({ ok: false, error: 'action?' });
        await saveVar('BASKET_STATE', JSON.stringify(bk));
        return res.status(200).json({ ok: true });
      }
      const st = loadState(vars, today), b = st.books[body.book];
      if (!b) return res.status(400).json({ ok: false, error: '장부 이름이 이상해요' });
      if (body.action === 'deposit') {
        const amt = Math.round(Number(body.amt) * 100) / 100;
        if (!(amt > 0 && amt <= 10000000)) return res.status(400).json({ ok: false, error: '금액이 이상해요' });
        b.cash += amt; b.deps.push({ d: today, amt }); b.force = true;
      } else if (body.action === 'undo') {
        const dp = b.deps[b.deps.length - 1];
        if (!dp || !b.force) return res.status(400).json({ ok: false, error: '취소할 입금이 없거나 이미 매매에 반영됐어요' });
        if (b.cash < dp.amt) return res.status(400).json({ ok: false, error: '현금이 모자라요' });
        b.cash -= dp.amt; b.deps.pop();
      } else if (body.action === 'reset' && body.book === 'dca') {
        if (liveBooks(vars).includes('dca') && b.qty > 0) return res.status(400).json({ ok: false, error: '계좌2에 실제로 들고 있어서 리셋 못 해요. 먼저 다 팔아 주세요' });
        st.books.dca = { seed: 0, cash: 0, qty: 0, trades: [], hist: [], deps: [], start: today };
      } else return res.status(400).json({ ok: false, error: 'action?' });
      await saveVar('ANTVT_STATE', JSON.stringify(st));
      return res.status(200).json({ ok: true });
    }
    const st = loadState(vars, today), band = num(vars.ANTVT_BAND, 0.10), bk = loadBasket(vars, today);
    const [s, sigs] = await Promise.all([signal(vars), basketSignals(vars, bk)]);
    const plans = Object.fromEntries(Object.entries(st.books).map(([k, b]) => [k, planBook(b, s, band)]));
    const lb = liveBooks(vars), L = loadLive(vars);
    return res.status(200).json({ ok: true, mode: String(vars.ANTVT_MODE || 'PAPER').toUpperCase(), band, state: st, plans, signal: s,
      live: { books: lb, date: L.date || null, orders: L.orders, log: L.log.slice(0, 10) },
      basket: { state: bk, sigs, plan: planBasket(bk, sigs, band) } });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
}
